DO $$
DECLARE
  v_sbu uuid := '11111111-1111-1111-1111-111111111111';
  v_unit uuid := '33333333-3333-3333-3333-333333333333';
  v_result jsonb;
  v_item jsonb;
  v_after_name text := NULL;
  v_after_id uuid := NULL;
  v_seen uuid[] := ARRAY[]::uuid[];
  v_row_count integer;
  v_boundary integer;
BEGIN
  v_result := public.inventory_catalogue_dashboard(v_sbu, '', NULL, NULL, 50);
  IF (v_result #>> '{summary,count}')::integer <> 1203
     OR (v_result #>> '{summary,activeCount}')::integer <> 601
     OR (v_result #>> '{summary,quantity}')::integer <> 602
     OR (v_result #>> '{summary,lowStockCount}')::integer <> 601
     OR (v_result #>> '{summary,value}')::numeric <> 1204 THEN
    RAISE EXCEPTION 'Corporate summary does not cover all transfer-linked products: %', v_result->'summary';
  END IF;
  LOOP
    v_result := public.inventory_catalogue_dashboard(v_sbu, 'Lace', v_after_name, v_after_id, 50);
    v_row_count := 0;
    FOR v_item IN SELECT * FROM jsonb_array_elements(v_result->'items') LIMIT 50 LOOP
      IF (v_item->>'id')::uuid = ANY(v_seen) THEN RAISE EXCEPTION 'Duplicate product'; END IF;
      v_seen := array_append(v_seen, (v_item->>'id')::uuid);
      v_after_name := v_item->>'name';
      v_after_id := (v_item->>'id')::uuid;
      v_row_count := v_row_count + 1;
    END LOOP;
    EXIT WHEN v_row_count < 50;
  END LOOP;
  IF cardinality(v_seen) <> 1203 THEN RAISE EXCEPTION 'Incomplete corporate pagination'; END IF;

  v_result := public.inventory_stock_dashboard(v_sbu, NULL, '', NULL, NULL, 50);
  IF (v_result #>> '{summary,count}')::integer <> 1203
     OR (v_result #>> '{summary,quantity}')::integer <> 602
     OR (v_result #>> '{summary,value}')::numeric <> 1204
     OR jsonb_array_length(v_result->'items') <> 51 THEN
    RAISE EXCEPTION 'Incorrect SBU summary or page: %', v_result->'summary';
  END IF;
  v_after_name := NULL;
  v_after_id := NULL;
  v_seen := ARRAY[]::uuid[];
  LOOP
    v_result := public.inventory_stock_dashboard(v_sbu, NULL, '', v_after_name, v_after_id, 50);
    v_row_count := 0;
    FOR v_item IN SELECT * FROM jsonb_array_elements(v_result->'items') LIMIT 50 LOOP
      IF (v_item->>'product_id')::uuid = ANY(v_seen) THEN RAISE EXCEPTION 'Duplicate stock item'; END IF;
      v_seen := array_append(v_seen, (v_item->>'product_id')::uuid);
      v_after_name := v_item->>'product_name';
      v_after_id := (v_item->>'product_id')::uuid;
      v_row_count := v_row_count + 1;
    END LOOP;
    EXIT WHEN v_row_count < 50;
  END LOOP;
  IF cardinality(v_seen) <> 1203 THEN RAISE EXCEPTION 'Incomplete stock pagination'; END IF;
  v_result := public.inventory_stock_dashboard(NULL, v_unit, 'SHARED-1203', NULL, NULL, 50);
  IF (v_result #>> '{summary,count}')::integer <> 1 THEN
    RAISE EXCEPTION 'Unit search and scope failed';
  END IF;
  v_result := public.inventory_stock_dashboard('22222222-2222-2222-2222-222222222222', NULL, '', NULL, NULL, 50);
  IF (v_result #>> '{summary,count}')::integer <> 0 OR jsonb_array_length(v_result->'items') <> 0 THEN
    RAISE EXCEPTION 'Empty SBU scope leaked data';
  END IF;
  IF has_function_privilege('authenticated', 'public.inventory_stock_dashboard(uuid,uuid,text,text,uuid,integer)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.inventory_catalogue_dashboard(uuid,text,text,uuid,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Inventory RPC grant is too broad';
  END IF;
  FOREACH v_boundary IN ARRAY ARRAY[1001, 1000, 999] LOOP
    DELETE FROM public.transfer_line_items
    WHERE product_id > ('00000000-0000-0000-0000-' || lpad(to_hex(v_boundary), 12, '0'))::uuid;
    DELETE FROM public.sbu_stock
    WHERE product_id > ('00000000-0000-0000-0000-' || lpad(to_hex(v_boundary), 12, '0'))::uuid;
    v_result := public.inventory_catalogue_dashboard(v_sbu, '', NULL, NULL, 50);
    IF (v_result #>> '{summary,count}')::integer <> v_boundary THEN
      RAISE EXCEPTION 'Wrong corporate boundary count at %', v_boundary;
    END IF;
    v_result := public.inventory_stock_dashboard(v_sbu, NULL, '', NULL, NULL, 50);
    IF (v_result #>> '{summary,count}')::integer <> v_boundary THEN
      RAISE EXCEPTION 'Wrong stock boundary count at %', v_boundary;
    END IF;
  END LOOP;
  INSERT INTO public.products VALUES
    ('44444444-4444-4444-4444-444444444441', 'Prefix match', 'BU-prefix', 0, 0, NULL, false),
    ('44444444-4444-4444-4444-444444444442', 'Approved match', 'SHARED-approved', 0, 0, NULL, true),
    ('44444444-4444-4444-4444-444444444443', 'Pending match', 'SHARED-pending', 0, 0, NULL, true);
  INSERT INTO public.supplier_grns VALUES
    ('55555555-5555-5555-5555-555555555551', v_sbu, 'GRN_APPROVED'),
    ('55555555-5555-5555-5555-555555555552', v_sbu, 'PENDING');
  INSERT INTO public.supplier_grn_line_items VALUES
    ('55555555-5555-5555-5555-555555555551', '44444444-4444-4444-4444-444444444442'),
    ('55555555-5555-5555-5555-555555555552', '44444444-4444-4444-4444-444444444443');
  v_result := public.inventory_catalogue_dashboard(v_sbu, 'match', NULL, NULL, 50);
  IF (v_result #>> '{summary,count}')::integer <> 2
     OR (v_result #>> '{summary,activeCount}')::integer <> 1 THEN
    RAISE EXCEPTION 'SKU prefix, approved GRN, or inactive membership is incorrect';
  END IF;
  RAISE NOTICE 'Inventory dashboard SQL assertions passed';
END;
$$;
