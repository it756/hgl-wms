-- Run only against an isolated database after applying all migrations.
BEGIN;

DO $$
DECLARE
  v_actor_a uuid := gen_random_uuid();
  v_actor_b uuid := gen_random_uuid();
  v_finance uuid := gen_random_uuid();
  v_unit_a uuid := gen_random_uuid();
  v_unit_b uuid := gen_random_uuid();
  v_sbu uuid := gen_random_uuid();
  v_product uuid := gen_random_uuid();
  v_supplier_grn uuid;
  v_transfer jsonb;
  v_first jsonb;
  v_second jsonb;
  v_return jsonb;
  v_items jsonb;
  v_photos jsonb;
BEGIN
  IF has_function_privilege('authenticated', 'public.submit_grn_with_photos_atomic(uuid,uuid,date,text,jsonb,jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.submit_grn_with_photos_atomic(uuid,uuid,date,text,jsonb,jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Photo-backed receipt privileges are incorrect';
  END IF;

  INSERT INTO auth.users (id) VALUES (v_actor_a), (v_actor_b), (v_finance);
  INSERT INTO public.sbus (id, name, code) VALUES (v_sbu, 'Migration test SBU', 'MIG-TEST');
  INSERT INTO public.sbu_units (id, name, code, sbu_id)
  VALUES (v_unit_a, 'A', 'A', v_sbu), (v_unit_b, 'B', 'B', v_sbu);
  INSERT INTO public.profiles (id, role, sbu_id, unit_id)
  VALUES (v_actor_a, 'UNIT_STAFF', v_sbu, v_unit_a),
         (v_actor_b, 'UNIT_STAFF', v_sbu, v_unit_b),
         (v_finance, 'FINANCE_MANAGER', v_sbu, NULL);
  INSERT INTO public.products (id, name, sku, stock_quantity)
  VALUES (v_product, 'Migration test product', 'MIG-TEST', 100);

  v_transfer := public.create_transfer_request_atomic(
    v_actor_a, 'TR-MIG-TEST', v_unit_a, NULL, NULL, NULL,
    jsonb_build_array(jsonb_build_object('product_id', v_product, 'requested_quantity', 5))
  );
  IF NOT EXISTS (
    SELECT 1 FROM public.transfer_line_items
     WHERE transfer_request_id = (v_transfer->>'id')::uuid AND destination_unit_id = v_unit_a
  ) THEN
    RAISE EXCEPTION 'Atomic transfer did not populate its destination unit';
  END IF;
  INSERT INTO public.transfer_line_items (transfer_request_id, product_id, requested_quantity, destination_unit_id)
  VALUES ((v_transfer->>'id')::uuid, v_product, 5, v_unit_b);
  UPDATE public.transfer_requests SET status = 'ISSUED' WHERE id = (v_transfer->>'id')::uuid;

  v_items := jsonb_build_array(jsonb_build_object('product_id', v_product, 'issued_quantity', 5, 'quantity_received', 4));
  v_photos := jsonb_build_array(jsonb_build_object('storage_path', 'grn/migration-test-a.jpg', 'file_name', 'a.jpg', 'file_size', 4, 'mime_type', 'image/jpeg'));
  BEGIN
    PERFORM public.submit_grn_with_photos_atomic(v_actor_a, (v_transfer->>'id')::uuid, NULL, NULL, v_items, '[]'::jsonb);
    RAISE EXCEPTION 'Receipt without photos unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%parcel photos%' THEN RAISE; END IF;
  END;

  v_first := public.submit_grn_with_photos_atomic(v_actor_a, (v_transfer->>'id')::uuid, NULL, NULL, v_items, v_photos);
  IF v_first->>'status' <> 'PARTIALLY_RECEIVED' THEN
    RAISE EXCEPTION 'First destination did not leave the transfer partially received';
  END IF;
  BEGIN
    PERFORM public.submit_grn_with_photos_atomic(v_actor_b, (v_transfer->>'id')::uuid, NULL, NULL, v_items, v_photos);
    RAISE EXCEPTION 'Receipt with duplicate photo metadata unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  IF (SELECT count(*) FROM public.grns WHERE transfer_request_id = (v_transfer->>'id')::uuid) <> 1 THEN
    RAISE EXCEPTION 'Receipt was not rolled back when photo metadata failed';
  END IF;

  v_photos := jsonb_build_array(jsonb_build_object('storage_path', 'grn/migration-test-b.jpg', 'file_name', 'b.jpg', 'file_size', 4, 'mime_type', 'image/jpeg'));
  v_second := public.submit_grn_with_photos_atomic(v_actor_b, (v_transfer->>'id')::uuid, NULL, NULL, v_items, v_photos);
  IF v_second->>'status' <> 'COMPLETED_WITH_VARIANCE'
     OR v_second->>'proposal_id' IS DISTINCT FROM v_first->>'proposal_id' THEN
    RAISE EXCEPTION 'Final destination did not complete with a shared variance proposal';
  END IF;

  v_photos := jsonb_build_array(jsonb_build_object('storage_path', 'return/migration-test.jpg', 'file_name', 'return.jpg', 'file_size', 4, 'mime_type', 'image/jpeg'));
  v_return := public.create_return_request_with_photos_atomic(
    v_actor_a, 'RTN-MIG-TEST', (v_transfer->>'id')::uuid, 'Damaged', NULL,
    jsonb_build_array(jsonb_build_object('product_id', v_product, 'quantity_to_return', 1)), v_photos
  );
  IF v_return->>'status' <> 'PENDING_APPROVAL'
     OR NOT EXISTS (SELECT 1 FROM public.transaction_documents WHERE transaction_id = (v_return->>'id')::uuid) THEN
    RAISE EXCEPTION 'Return request and photo were not created together';
  END IF;

  INSERT INTO public.supplier_grns (reference_number, supplier_name, received_by)
  VALUES ('SGRN-MIG-TEST', 'Supplier', v_actor_a) RETURNING id INTO v_supplier_grn;
  INSERT INTO public.supplier_grn_line_items (supplier_grn_id, product_id, quantity_received, expiry_date)
  VALUES (v_supplier_grn, v_product, 1, '2030-01-02');
  PERFORM public.decide_supplier_grn_atomic(v_supplier_grn, v_finance, 'approve', NULL);
  IF (SELECT expiry_date FROM public.products WHERE id = v_product) <> DATE '2030-01-02' THEN
    RAISE EXCEPTION 'Supplier approval did not preserve expiry tracking';
  END IF;
END;
$$;

ROLLBACK;
