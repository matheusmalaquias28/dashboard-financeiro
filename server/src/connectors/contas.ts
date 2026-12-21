/**
 * Contas a pagar e a receber (salários, aluguel, impostos, faturas de cartão etc.), importadas uma vez
 * do painel "Fluxo de caixa" para a tabela dashboard_financeiro.contas
 * (supabase/migrations/20261221000000_contas.sql). O painel só lê do próprio banco: não há conexão com
 * o Fluxo de caixa e nenhum dado fica no código.
 *
 * Duplicidades (fica só um registro de cada movimentação):
 *   1. dentro do próprio Fluxo de caixa: mesmo id, ou mesmo tipo + descrição + vencimento + valor;
 *   2. "Recebido até DD/MM": é o total de recebimentos que o Asaas e a InfinitePay já trazem
 *      um a um neste painel, então fica de fora;
 *   3. contra as outras fontes (ver dedupeContas em connectors/index.ts): se um banco já trouxe
 *      a mesma movimentação (mesmo sentido, mesmo valor, datas a até 3 dias), vale a do banco.
 */
import { createStore } from '../store.js';
import type { Connector, SourceData, Transaction, Window } from '../types.js';
import { round2, today } from '../util.js';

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
  /** quando foi importada (ISO) */
  importedAt?: string;
}

export const contasStore = createStore<FluxoItem>('contas');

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

const fmt = (iso: string) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });

export const contas: Connector = {
  id: 'contas',

  async load(window: Window): Promise<SourceData> {
    const base = { id: 'contas' as const, name: 'Contas', role: 'Contas a pagar e receber · Fluxo de caixa', balance: null, balanceUpdatedAt: null, realtime: false };
    let stored: FluxoItem[];
    try {
      stored = await contasStore.all();
    } catch (err) {
      return { status: { ...base, state: 'error', message: `Falha ao ler as contas: ${(err as Error).message}` }, transactions: [], subscriptions: [] };
    }
    if (stored.length === 0) {
      return {
        status: {
          ...base, state: 'pending_access', message: 'Nenhuma conta importada ainda',
          nextSteps: ['Rodar supabase/migrations/20261221000000_contas.sql no SQL Editor', 'Importar as contas do Fluxo de caixa para a tabela dashboard_financeiro.contas'],
        },
        transactions: [],
        subscriptions: [],
      };
    }

    const now = today();
    const { items, repeated } = uniqueItems(stored);
    const resumos = items.filter(isResumoDeRecebimentos);
    const transactions = items
      .filter((i) => !isResumoDeRecebimentos(i))
      .map((i) => toTransaction(i, now))
      .filter((t) => {
        const d = t.paidDate ?? t.dueDate ?? '';
        return d >= window.from && d <= window.to;
      });

    const importedAt = stored.reduce<string | undefined>((acc, i) => (i.importedAt && (!acc || i.importedAt > acc) ? i.importedAt : acc), undefined);
    const notes = [
      repeated > 0 && `${repeated} repetido(s) no Fluxo de caixa ignorado(s)`,
      resumos.length > 0 && `${resumos.length} resumo(s) "Recebido até" fora (os recebimentos já vêm do Asaas/InfinitePay)`,
    ].filter(Boolean);

    return {
      status: {
        ...base,
        state: 'connected',
        message: `${transactions.length} lançamentos${importedAt ? ` · importados em ${fmt(importedAt)}` : ''}${notes.length ? ` · ${notes.join(' · ')}` : ''}`,
      },
      transactions,
      subscriptions: [],
    };
  },
};
