/**
 * Contas a pagar e a receber lançadas à mão no painel "Fluxo de caixa" (salários, aluguel, impostos,
 * faturas de cartão etc.). Lidas ao vivo pela API dele (GET <FLUXO_CAIXA_URL>/api/estado, cabeçalho
 * x-senha = FLUXO_CAIXA_SENHA): nenhum dado fica no código.
 *
 * Duplicidades (fica só um registro de cada movimentação):
 *   1. dentro do próprio Fluxo de caixa: mesmo id, ou mesmo tipo + descrição + vencimento + valor;
 *   2. "Recebido até DD/MM": é o total de recebimentos que o Asaas e a InfinitePay já trazem
 *      um a um neste painel, então fica de fora;
 *   3. contra as outras fontes (ver dedupeContas em connectors/index.ts): se um banco já trouxe
 *      a mesma movimentação (mesmo sentido, mesmo valor, datas a até 3 dias), vale a do banco.
 */
import { config } from '../config.js';
import { remember } from '../store.js';
import type { Connector, SourceData, Transaction, Window } from '../types.js';
import { fetchJson, HttpError, round2, today } from '../util.js';

export interface FluxoItem {
  id: string;
  tipo: 'pagar' | 'receber';
  desc: string;
  cat: string;
  valor: number;
  /** vencimento YYYY-MM-DD */
  venc: string;
  /** pago / recebido */
  done: boolean;
  /** data do pagamento YYYY-MM-DD ('' se em aberto) */
  pago: string;
  /** conta recorrente (repete todo mês) */
  rec: boolean;
}

interface FluxoEstado {
  rev?: number;
  state?: { items?: FluxoItem[] };
}

const norm = (s: string) =>
  (s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** "Recebido até 25/11": resumo de recebimentos já detalhados pelo Asaas/InfinitePay */
export const isResumoDeRecebimentos = (i: FluxoItem) => i.tipo === 'receber' && /^recebido ate\b/.test(norm(i.desc));

/** Remove repetidos do próprio Fluxo de caixa. Entre dois iguais, fica o que já está pago. */
export function uniqueItems(items: FluxoItem[]): { items: FluxoItem[]; repeated: number } {
  const byId = new Map<string, FluxoItem>();
  for (const i of items) byId.set(i.id, i);
  const byKey = new Map<string, FluxoItem>();
  for (const i of byId.values()) {
    const key = [i.tipo, norm(i.desc), i.venc, round2(i.valor).toFixed(2)].join('|');
    const prev = byKey.get(key);
    if (!prev || (!prev.done && i.done)) byKey.set(key, i);
  }
  return { items: [...byKey.values()], repeated: items.length - byKey.size };
}

export function toTransaction(i: FluxoItem, now: string): Transaction {
  const sameLabel = norm(i.desc) === norm(i.cat) || !i.cat?.trim();
  const category = i.cat?.trim() ? i.cat.trim() : 'Conta';
  return {
    id: `contas_${i.id}`,
    source: 'contas',
    direction: i.tipo === 'receber' ? 'in' : 'out',
    status: i.done ? 'received' : i.venc < now ? 'overdue' : 'pending',
    method: 'other',
    amount: round2(Number(i.valor) || 0),
    paidDate: i.done ? i.pago || i.venc : undefined,
    dueDate: i.venc,
    // na tabela: quem recebe em cima, a categoria embaixo
    customer: sameLabel ? undefined : i.desc.trim(),
    description: (sameLabel ? i.desc.trim() : category) + (i.rec ? ' · recorrente' : ''),
  };
}

/** Lê o Fluxo de caixa (guardado 5 min para não consultar a cada abertura do painel) */
function fetchItems(): Promise<{ items: FluxoItem[]; rev: number | null; fetchedAt: string }> {
  const { url, senha } = config.fluxoCaixa;
  return remember('contas:fluxo-de-caixa', 300, async () => {
    const raw = await fetchJson<FluxoEstado>(`${url}/api/estado`, { headers: { 'x-senha': senha }, cache: 'no-store', timeoutMs: 15_000 });
    const items = raw?.state?.items;
    if (!Array.isArray(items)) throw new Error('resposta sem a lista de contas');
    return { items, rev: raw.rev ?? null, fetchedAt: new Date().toISOString() };
  });
}

const fmt = (iso: string) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });

export const contas: Connector = {
  id: 'contas',

  async load(window: Window): Promise<SourceData> {
    const base = { id: 'contas' as const, name: 'Contas', role: 'Contas a pagar e receber · Fluxo de caixa', balance: null, balanceUpdatedAt: null, realtime: false };
    if (!config.fluxoCaixa.url || !config.fluxoCaixa.senha) {
      return {
        status: {
          ...base, state: 'pending_access', message: 'Configure FLUXO_CAIXA_URL e FLUXO_CAIXA_SENHA',
          nextSteps: ['FLUXO_CAIXA_URL = endereço do painel Fluxo de caixa', 'FLUXO_CAIXA_SENHA = senha de acesso dele', 'No .env e nas variáveis de ambiente da Vercel'],
        },
        transactions: [],
        subscriptions: [],
      };
    }

    let fetched: Awaited<ReturnType<typeof fetchItems>>;
    try {
      fetched = await fetchItems();
    } catch (err) {
      const message = err instanceof HttpError && err.status === 401 ? 'Senha recusada: confira FLUXO_CAIXA_SENHA' : `Falha ao ler o Fluxo de caixa: ${(err as Error).message}`;
      return { status: { ...base, state: 'error', message }, transactions: [], subscriptions: [] };
    }

    const now = today();
    const { items, repeated } = uniqueItems(fetched.items);
    const resumos = items.filter(isResumoDeRecebimentos);
    const transactions = items
      .filter((i) => !isResumoDeRecebimentos(i))
      .map((i) => toTransaction(i, now))
      .filter((t) => {
        const d = t.paidDate ?? t.dueDate ?? '';
        return d >= window.from && d <= window.to;
      });

    const notes = [
      repeated > 0 && `${repeated} repetido(s) no Fluxo de caixa ignorado(s)`,
      resumos.length > 0 && `${resumos.length} resumo(s) "Recebido até" fora (os recebimentos já vêm do Asaas/InfinitePay)`,
    ].filter(Boolean);

    return {
      status: {
        ...base,
        state: 'connected',
        message: `${transactions.length} lançamentos · lido em ${fmt(fetched.fetchedAt)}${notes.length ? ` · ${notes.join(' · ')}` : ''}`,
      },
      transactions,
      subscriptions: [],
    };
  },
};
