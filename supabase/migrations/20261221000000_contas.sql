-- Dashboard Financeiro · Contas a pagar e receber (fonte "Contas" do painel)
-- Lançamentos importados do painel "Fluxo de caixa" (salários, aluguel, impostos, faturas…).
-- Só cria uma tabela nova no schema "dashboard_financeiro"; não altera nada existente. Pode rodar mais de uma vez.
-- Como aplicar: Supabase > SQL Editor > colar este arquivo > Run.

create table if not exists dashboard_financeiro.contas (
  id         text primary key,                    -- id do lançamento na origem
  data       jsonb not null,                      -- tipo, descrição, categoria, valor, vencimento, pagamento
  tipo       text    generated always as (data ->> 'tipo') stored,
  vencimento text    generated always as (data ->> 'venc') stored,
  valor      numeric generated always as ((data ->> 'valor')::numeric) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists contas_vencimento_idx on dashboard_financeiro.contas (vencimento);

-- ---------------------------------------------------------------- segurança
-- Só o servidor do painel (service_role) lê e grava; o painel financeiro já é restrito a administradores.
-- Usuários logados (inclusive os da outra aplicação que usa o mesmo Supabase) não acessam a tabela.
alter table dashboard_financeiro.contas enable row level security;
grant all on dashboard_financeiro.contas to service_role;
revoke all on dashboard_financeiro.contas from anon, authenticated;
