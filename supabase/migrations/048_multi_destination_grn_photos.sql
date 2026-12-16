-- Preserve atomic GRN submission while receiving each destination separately.
CREATE OR REPLACE FUNCTION public.submit_grn_atomic(
  p_actor_id uuid,
  p_transfer_request_id uuid,
  p_date_received date,
  p_condition_notes text,
  p_items jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor record;
  v_transfer record;
  v_item record;
  v_grn_id uuid;
  v_line_id uuid;
  v_proposal_id uuid;
  v_has_variance boolean := false;
  v_status text;
  v_delta integer;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'submit_grn_atomic: at least one line item is required';
  END IF;

  SELECT id, role, sbu_id, unit_id, is_active INTO v_actor
    FROM public.profiles WHERE id = p_actor_id FOR SHARE;
  IF NOT FOUND OR COALESCE(v_actor.is_active, false) IS FALSE THEN
    RAISE EXCEPTION 'submit_grn_atomic: active actor profile not found';
  END IF;
  IF v_actor.role IS DISTINCT FROM 'UNIT_STAFF' THEN
    RAISE EXCEPTION 'submit_grn_atomic: forbidden role %', v_actor.role;
  END IF;
  IF v_actor.unit_id IS NULL THEN
    RAISE EXCEPTION 'submit_grn_atomic: no unit assigned to your account';
  END IF;

  SELECT * INTO v_transfer FROM public.transfer_requests
    WHERE id = p_transfer_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submit_grn_atomic: transfer request not found';
  END IF;
  IF v_actor.sbu_id IS DISTINCT FROM v_transfer.sbu_id THEN
    RAISE EXCEPTION 'submit_grn_atomic: actor SBU does not match transfer SBU';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.grns
     WHERE transfer_request_id = p_transfer_request_id AND unit_id = v_actor.unit_id
  ) THEN
    RAISE EXCEPTION 'submit_grn_atomic: your unit has already submitted a GRN for this transfer';
  END IF;
  IF v_transfer.status NOT IN ('ISSUED', 'PARTIALLY_RECEIVED') THEN
    RAISE EXCEPTION 'submit_grn_atomic: transfer must be ISSUED or PARTIALLY_RECEIVED (current: %)', v_transfer.status;
  END IF;

  FOR v_item IN
    SELECT * FROM jsonb_to_recordset(p_items)
      AS x(product_id uuid, issued_quantity integer, quantity_received integer, variance_notes text)
  LOOP
    IF v_item.product_id IS NULL OR v_item.issued_quantity IS NULL
       OR v_item.quantity_received IS NULL OR v_item.issued_quantity < 0
       OR v_item.quantity_received < 0 THEN
      RAISE EXCEPTION 'submit_grn_atomic: product and nonnegative quantities are required';
    END IF;
    IF v_item.issued_quantity <> v_item.quantity_received THEN
      v_has_variance := true;
    END IF;
  END LOOP;

  -- Match the complete multiset of this unit's request lines, including duplicates.
  IF EXISTS (
    (SELECT product_id, requested_quantity
       FROM public.transfer_line_items
      WHERE transfer_request_id = p_transfer_request_id AND destination_unit_id = v_actor.unit_id
     EXCEPT ALL
     SELECT product_id, issued_quantity FROM jsonb_to_recordset(p_items)
       AS x(product_id uuid, issued_quantity integer))
    UNION ALL
    (SELECT product_id, issued_quantity FROM jsonb_to_recordset(p_items)
       AS x(product_id uuid, issued_quantity integer)
     EXCEPT ALL
     SELECT product_id, requested_quantity
       FROM public.transfer_line_items
      WHERE transfer_request_id = p_transfer_request_id AND destination_unit_id = v_actor.unit_id)
  ) THEN
    RAISE EXCEPTION 'submit_grn_atomic: line items do not match your unit''s transfer lines';
  END IF;

  INSERT INTO public.grns (
    transfer_request_id, unit_id, received_by, date_received, condition_notes,
    has_variance, acknowledged, created_at, updated_at
  ) VALUES (
    p_transfer_request_id, v_actor.unit_id, p_actor_id, COALESCE(p_date_received, CURRENT_DATE),
    p_condition_notes, v_has_variance, true, now(), now()
  ) RETURNING id INTO v_grn_id;

  IF v_has_variance THEN
    SELECT id INTO v_proposal_id FROM public.variance_proposals
     WHERE transfer_request_id = p_transfer_request_id AND status = 'PENDING_FINANCE_REVIEW'
     FOR UPDATE;
    IF v_proposal_id IS NULL THEN
      INSERT INTO public.variance_proposals (
        transfer_request_id, grn_id, proposed_by, proposal_notes, status, created_at, updated_at
      ) VALUES (
        p_transfer_request_id, v_grn_id, p_actor_id,
        COALESCE(p_condition_notes, 'Auto-raised from receipt - variance detected when staff confirmed quantities.'),
        'PENDING_FINANCE_REVIEW', now(), now()
      ) RETURNING id INTO v_proposal_id;
    END IF;
  END IF;

  FOR v_item IN
    SELECT * FROM jsonb_to_recordset(p_items)
      AS x(product_id uuid, issued_quantity integer, quantity_received integer, variance_notes text)
  LOOP
    INSERT INTO public.grn_line_items (
      grn_id, product_id, issued_quantity, quantity_received, variance_notes, created_at
    ) VALUES (
      v_grn_id, v_item.product_id, v_item.issued_quantity, v_item.quantity_received,
      v_item.variance_notes, now()
    ) RETURNING id INTO v_line_id;

    v_delta := v_item.quantity_received - v_item.issued_quantity;
    IF v_delta <> 0 THEN
      INSERT INTO public.variance_proposal_lines (
        proposal_id, grn_line_item_id, product_id, variance_quantity, recommended_resolution, created_at
      ) VALUES (
        v_proposal_id, v_line_id, v_item.product_id, v_delta,
        CASE WHEN v_delta < 0 THEN 'damage_writeoff' ELSE 'stock_reintegration' END, now()
      );
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM public.transfer_line_items tli
     WHERE tli.transfer_request_id = p_transfer_request_id
       AND NOT EXISTS (
         SELECT 1 FROM public.grns g
          WHERE g.transfer_request_id = p_transfer_request_id
            AND g.unit_id = tli.destination_unit_id
       )
  ) THEN
    v_status := 'PARTIALLY_RECEIVED';
  ELSIF EXISTS (
    SELECT 1 FROM public.grns
     WHERE transfer_request_id = p_transfer_request_id AND has_variance
  ) THEN
    v_status := 'COMPLETED_WITH_VARIANCE';
  ELSE
    v_status := 'COMPLETED';
  END IF;

  UPDATE public.transfer_requests SET status = v_status, updated_at = now()
   WHERE id = p_transfer_request_id;
  INSERT INTO public.audit_logs(entity_type, entity_id, action, performed_by, new_value, created_at)
  VALUES (
    'grn', v_grn_id::text, 'create', p_actor_id,
    jsonb_build_object('transfer_request_id', p_transfer_request_id, 'has_variance', v_has_variance,
                       'status', v_status, 'proposal_id', v_proposal_id), now()
  );
  RETURN jsonb_build_object('grn_id', v_grn_id, 'status', v_status,
                            'has_variance', v_has_variance, 'proposal_id', v_proposal_id);
END;
$$;
