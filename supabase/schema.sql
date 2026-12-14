create table if not exists public.orders (
    id uuid primary key,
    customer jsonb not null,
    items jsonb not null,
    shipping_address jsonb not null,
    subtotal_cents integer not null check (subtotal_cents >= 0),
    shipping_cents integer not null check (shipping_cents >= 0),
    total_cents integer not null check (total_cents = subtotal_cents + shipping_cents),
    status text not null default 'created'
        check (status in ('created', 'paid', 'canceled')),
    payment_status text not null default 'pending',
    payment_method text not null default 'Mercado Pago',
    payment_id text,
    preference_id text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    check (jsonb_typeof(items) = 'array')
);

create index if not exists orders_updated_at_id_idx
    on public.orders (updated_at, id);

alter table public.orders enable row level security;
revoke all on public.orders from anon, authenticated;
grant select, insert, update on public.orders to service_role;

create or replace function public.set_order_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists set_order_updated_at on public.orders;
create trigger set_order_updated_at
before update on public.orders
for each row execute function public.set_order_updated_at();
