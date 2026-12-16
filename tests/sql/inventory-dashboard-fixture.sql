CREATE TABLE public.sbus (id uuid PRIMARY KEY, code text);
CREATE TABLE public.products (
  id uuid PRIMARY KEY, name text NOT NULL, sku text NOT NULL,
  stock_quantity integer NOT NULL, low_stock_threshold integer NOT NULL,
  unit_cost numeric, is_active boolean NOT NULL
);
CREATE TABLE public.transfer_requests (id uuid PRIMARY KEY, sbu_id uuid);
CREATE TABLE public.transfer_line_items (transfer_request_id uuid, product_id uuid);
CREATE TABLE public.supplier_grns (id uuid PRIMARY KEY, sbu_id uuid, status text);
CREATE TABLE public.supplier_grn_line_items (supplier_grn_id uuid, product_id uuid);
CREATE TABLE public.sbu_stock (
  sbu_id uuid, product_id uuid, quantity integer, product_name text, sku text,
  unit_of_measure text, unit_cost numeric, is_active boolean, sbu_name text, sbu_code text
);
CREATE TABLE public.unit_stock (
  unit_id uuid, sbu_id uuid, product_id uuid, quantity integer, product_name text, sku text,
  unit_of_measure text, unit_cost numeric, is_active boolean, sbu_name text, sbu_code text
);

INSERT INTO public.sbus VALUES ('11111111-1111-1111-1111-111111111111', 'BU');
INSERT INTO public.products
SELECT ('00000000-0000-0000-0000-' || lpad(to_hex(n), 12, '0'))::uuid,
       'Lace', 'SHARED-' || n, n % 2, 0, 2, n % 2 = 0
FROM generate_series(1, 1203) n;
INSERT INTO public.transfer_requests
SELECT ('10000000-0000-0000-0000-' || lpad(to_hex(n), 12, '0'))::uuid,
       '11111111-1111-1111-1111-111111111111'
FROM generate_series(1, 1203) n;
INSERT INTO public.transfer_line_items
SELECT ('10000000-0000-0000-0000-' || lpad(to_hex(n), 12, '0'))::uuid,
       ('00000000-0000-0000-0000-' || lpad(to_hex(n), 12, '0'))::uuid
FROM generate_series(1, 1203) n;
INSERT INTO public.sbu_stock
SELECT '11111111-1111-1111-1111-111111111111', id, stock_quantity,
       name, sku, 'unit', unit_cost, is_active, 'BU', 'BU'
FROM public.products;
INSERT INTO public.unit_stock
SELECT '33333333-3333-3333-3333-333333333333', * FROM public.sbu_stock;
