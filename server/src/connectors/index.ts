import type { SourceData, Transaction, Window } from '../types.js';
import { addMonths, endOfMonth, startOfMonth, today, TtlCache } from '../util.js';
import { asaas } from './asaas.js';
import { contas } from './contas.js';
import { infinitepay, store } from './infinitepay.js';
import { inter } from './inter.js';
import { cresol, sicoob } from './pending.js';

/** A ordem aqui define a ordem (e a cor) de cada fonte no painel */
export const connectors = [asaas, infinitepay, inter, sicoob, cresol, contas];

const cache = new TtlCache<SourceData[]>(5 * 60_000);

/** Janela fixa: 12 meses para trás (histórico) até o fim do mês seguinte (projeção) */
export function dataWindow(): Window {
  const now = today();
  return { from: startOfMonth(addMonths(now, -12)), to: endOfMonth(addMonths(now, 1)) };
}

export async function loadAll(): Promise<SourceData[]> {
  const window = dataWindow();
  // a versão muda a cada webhook; com o banco isso vale para todas as instâncias
  const version = await store.version().catch(() => 0);
  return cache.get(`${window.from}:${window.to}:${version}`, async () =>
    dedupeContas(await Promise.all(connectors.map((c) => c.load(window, { version })))),
  );
}

const dayDiff = (a: string, b: string) => Math.abs(Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86_400_000;
const dateOf = (t: Transaction) => t.paidDate ?? t.dueDate;

/**
 * As contas lançadas à mão no Fluxo de caixa podem já ter vindo de um banco (ex.: conta paga por Pix
 * no Asaas). Quando outra fonte tem a mesma movimentação (mesmo sentido, mesmo valor, datas a até 3 dias),
 * fica só a do banco, que é o registro real. Cada movimentação do banco cobre no máximo uma conta,
 * para dois pagamentos de mesmo valor no mesmo dia não sumirem por causa de um só lançamento.
 */
export function dedupeContas(data: SourceData[]): SourceData[] {
  const manual = data.find((d) => d.status.id === 'contas');
  if (!manual || manual.transactions.length === 0) return data;

  const pool = data
    .filter((d) => d !== manual)
    .flatMap((d) => d.transactions)
    .filter((t) => !t.internal && !t.demo && t.status !== 'refunded');
  const used = new Set<Transaction>();
  const kept: Transaction[] = [];
  let removed = 0;

  for (const t of manual.transactions) {
    const d = dateOf(t);
    let best: Transaction | undefined;
    let bestDiff = Infinity;
    for (const o of pool) {
      const od = dateOf(o);
      if (used.has(o) || !d || !od || o.direction !== t.direction || Math.abs(o.amount - t.amount) >= 0.005) continue;
      const diff = dayDiff(d, od);
      if (diff <= 3 && diff < bestDiff) {
        best = o;
        bestDiff = diff;
      }
    }
    if (best) {
      used.add(best);
      removed++;
    } else {
      kept.push(t);
    }
  }
  if (removed === 0) return data;

  const status = { ...manual.status, message: `${manual.status.message} · ${removed} já vinham de outra fonte (mantido o registro do banco)` };
  return data.map((d) => (d === manual ? { ...d, status, transactions: kept } : d));
}

export function invalidate() {
  cache.clear();
}
