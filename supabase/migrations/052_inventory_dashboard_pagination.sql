BEGIN;

CREATE OR REPLACE FUNCTION public.inventory_catalogue_dashboard(
  p_sbu_id uuid, p_search text, p_after_name text, p_after_id uuid, p_limit integer
) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  WITH filtered AS MATERIALIZED (
    SELECT p.*
    FROM public.products p
    WHERE (COALESCE(p_search, '') = '' OR p.name ILIKE '%' || p_search || '%')
      AND (
        p_sbu_id IS NULL
        OR EXISTS (SELECT 1 FROM public.sbus s
                   WHERE s.id = p_sbu_id AND p.sku ILIKE s.code || '-%')
        OR EXISTS (
          SELECT 1 FROM public.transfer_line_items li
          JOIN public.transfer_requests r ON r.id = li.transfer_request_id
          WHERE r.sbu_id = p_sbu_id AND li.product_id = p.id
        )
        OR EXISTS (
          SELECT 1 FROM public.supplier_grn_line_items li
          JOIN public.supplier_grns g ON g.id = li.supplier_grn_id
          WHERE g.sbu_id = p_sbu_id AND g.status = 'GRN_APPROVED' AND li.product_id = p.id
        )
      )
  ), page AS (
    SELECT * FROM filtered
    WHERE p_after_id IS NULL OR (name, id) > (p_after_name, p_after_id)
    ORDER BY name, id LIMIT p_limit + 1
  )
  SELECT jsonb_build_object(
    'items', COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY name, id) FROM page), '[]'::jsonb),
    'summary', (SELECT jsonb_build_object(
      'count', count(*),
      'activeCount', count(*) FILTER (WHERE is_active),
      'quantity', COALESCE(sum(stock_quantity), 0),
      'lowStockCount', count(*) FILTER (WHERE stock_quantity <= low_stock_threshold),
      'value', COALESCE(sum(stock_quantity * COALESCE(unit_cost, 0)), 0)
    ) FROM filtered)
  );
$$;

CREATE OR REPLACE FUNCTION public.inventory_stock_dashboard(
  p_sbu_id uuid, p_unit_id uuid, p_search text, p_after_name text, p_after_id uuid, p_limit integer
) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  WITH filtered AS MATERIALIZED (
    SELECT sbu_id, product_id, quantity, product_name, sku, unit_of_measure,
           unit_cost, is_active, sbu_name, sbu_code
    FROM public.sbu_stock
    WHERE p_unit_id IS NULL AND sbu_id = p_sbu_id
      AND (COALESCE(p_search, '') = '' OR strpos(lower(product_name), lower(p_search)) > 0
           OR strpos(lower(sku), lower(p_search)) > 0)
    UNION ALL
    SELECT sbu_id, product_id, quantity, product_name, sku, unit_of_measure,
           unit_cost, is_active, sbu_name, sbu_code
    FROM public.unit_stock
    WHERE p_unit_id IS NOT NULL AND unit_id = p_unit_id
      AND (COALESCE(p_search, '') = '' OR strpos(lower(product_name), lower(p_search)) > 0
           OR strpos(lower(sku), lower(p_search)) > 0)
  ), page AS (
    SELECT * FROM filtered
    WHERE p_after_id IS NULL OR (product_name, product_id) > (p_after_name, p_after_id)
    ORDER BY product_name, product_id LIMIT p_limit + 1
  )
  SELECT jsonb_build_object(
    'items', COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY product_name, product_id) FROM page), '[]'::jsonb),
    'summary', (SELECT jsonb_build_object(
      'count', count(*),
      'quantity', COALESCE(sum(quantity), 0),
      'value', COALESCE(sum(quantity * COALESCE(unit_cost, 0)), 0)
    ) FROM filtered)
  );
$$;

REVOKE ALL ON FUNCTION public.inventory_catalogue_dashboard(uuid, text, text, uuid, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.inventory_stock_dashboard(uuid, uuid, text, text, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.inventory_catalogue_dashboard(uuid, text, text, uuid, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.inventory_stock_dashboard(uuid, uuid, text, text, uuid, integer)
  TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
