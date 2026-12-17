-- Require BU Manager approval before a GRN contributes to station-level stock.
BEGIN;

ALTER TABLE public.grns
  ADD COLUMN IF NOT EXISTS approval_status text,
  ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_notes text;

UPDATE public.grns
   SET approval_status = 'APPROVED',
       approved_at = COALESCE(approved_at, created_at)
 WHERE approval_status IS NULL;

ALTER TABLE public.grns
  ALTER COLUMN approval_status SET DEFAULT 'PENDING_APPROVAL',
  ALTER COLUMN approval_status SET NOT NULL;

ALTER TABLE public.grns
  DROP CONSTRAINT IF EXISTS grns_approval_status_check;

ALTER TABLE public.grns
  ADD CONSTRAINT grns_approval_status_check
  CHECK (approval_status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED'));

COMMENT ON COLUMN public.grns.approval_status IS
  'Station-stock eligibility: new GRNs await BU Manager approval; legacy GRNs are backfilled as approved.';

-- A corrected GRN is a new row after rejection, so the former one-row-per-unit
-- constraint must be replaced by the state-aware guard in submit_grn_atomic.
DROP INDEX IF EXISTS public.idx_grns_transfer_unit_unique;

CREATE OR REPLACE VIEW public.unit_stock AS
SELECT
  gr.unit_id                                    AS unit_id,
  u.sbu_id                                       AS sbu_id,
  gli.product_id,
  SUM(gli.quantity_received)::integer           AS quantity,
  p.name                                        AS product_name,
  p.sku,
  p.unit_of_measure,
  p.unit_cost,
  p.is_active,
  u.name                                        AS unit_name,
  u.code                                        AS unit_code,
  s.name                                        AS sbu_name,
  s.code                                        AS sbu_code
FROM public.grn_line_items gli
JOIN public.grns gr              ON gr.id = gli.grn_id
JOIN public.transfer_requests tr ON tr.id = gr.transfer_request_id
JOIN public.products p           ON p.id = gli.product_id
JOIN public.sbu_units u          ON u.id = gr.unit_id
JOIN public.sbus s                ON s.id = u.sbu_id
WHERE tr.status <> 'CANCELLED'
  AND gr.approval_status = 'APPROVED'
GROUP BY
  gr.unit_id, u.sbu_id, gli.product_id,
  p.name, p.sku, p.unit_of_measure, p.unit_cost, p.is_active,
  u.name, u.code, s.name, s.code;

COMMENT ON VIEW public.unit_stock IS
  'Stock physically received by each sbu_unit via approved GRNs (quantity_received only), '
  'independent of sibling destinations on the same multi-destination transfer request. '
  'Does not deduct returns or sales — see sbu_stock for net SBU holdings and unit_sales for consumption.';

GRANT SELECT ON public.unit_stock TO authenticated;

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
  v_retry_after_rejection boolean := false;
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

  SELECT EXISTS (
    SELECT 1 FROM public.grns
     WHERE transfer_request_id = p_transfer_request_id
       AND unit_id = v_actor.unit_id
       AND approval_status = 'REJECTED'
  ) INTO v_retry_after_rejection;

  IF EXISTS (
    SELECT 1 FROM public.grns
     WHERE transfer_request_id = p_transfer_request_id
       AND unit_id = v_actor.unit_id
       AND approval_status <> 'REJECTED'
  ) THEN
    RAISE EXCEPTION 'submit_grn_atomic: your unit has already submitted a GRN awaiting or having approval';
  END IF;

  IF v_transfer.status NOT IN ('ISSUED', 'PARTIALLY_RECEIVED')
     AND NOT (
       v_retry_after_rejection
       AND v_transfer.status IN ('COMPLETED', 'COMPLETED_WITH_VARIANCE')
     ) THEN
    RAISE EXCEPTION 'submit_grn_atomic: transfer must be ISSUED or PARTIALLY_RECEIVED unless correcting a rejected GRN (current: %)', v_transfer.status;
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
    (SELECT ili.product_id, ili.quantity_issued
       FROM public.issuance_line_items ili
       JOIN public.issuances i ON i.id = ili.issuance_id
      WHERE i.transfer_request_id = p_transfer_request_id
        AND ili.destination_unit_id = v_actor.unit_id
     EXCEPT ALL
     SELECT product_id, issued_quantity FROM jsonb_to_recordset(p_items)
       AS x(product_id uuid, issued_quantity integer))
    UNION ALL
    (SELECT product_id, issued_quantity FROM jsonb_to_recordset(p_items)
       AS x(product_id uuid, issued_quantity integer)
     EXCEPT ALL
     SELECT ili.product_id, ili.quantity_issued
       FROM public.issuance_line_items ili
       JOIN public.issuances i ON i.id = ili.issuance_id
      WHERE i.transfer_request_id = p_transfer_request_id
        AND ili.destination_unit_id = v_actor.unit_id)
  ) THEN
    RAISE EXCEPTION 'submit_grn_atomic: line items do not match your unit''s issued quantities';
  END IF;

  INSERT INTO public.grns (
    transfer_request_id, unit_id, received_by, date_received, condition_notes,
    has_variance, acknowledged, approval_status, approved_by, approved_at,
    approval_notes, created_at, updated_at
  ) VALUES (
    p_transfer_request_id, v_actor.unit_id, p_actor_id, COALESCE(p_date_received, CURRENT_DATE),
    p_condition_notes, v_has_variance, true, 'PENDING_APPROVAL', NULL, NULL,
    NULL, now(), now()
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
            AND g.approval_status <> 'REJECTED'
       )
  ) THEN
    v_status := 'PARTIALLY_RECEIVED';
  ELSIF EXISTS (
    SELECT 1 FROM public.grns
     WHERE transfer_request_id = p_transfer_request_id
       AND has_variance
       AND approval_status <> 'REJECTED'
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
    jsonb_build_object(
      'transfer_request_id', p_transfer_request_id,
      'has_variance', v_has_variance,
      'approval_status', 'PENDING_APPROVAL',
      'transfer_status', v_status,
      'proposal_id', v_proposal_id,
      'retry_after_rejection', v_retry_after_rejection
    ), now()
  );
  RETURN jsonb_build_object(
    'grn_id', v_grn_id,
    'status', 'PENDING_APPROVAL',
    'transfer_status', v_status,
    'has_variance', v_has_variance,
    'proposal_id', v_proposal_id,
    'retry_after_rejection', v_retry_after_rejection
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.decide_grn_approval_atomic(
  p_actor_id uuid,
  p_grn_id uuid,
  p_action text,
  p_notes text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor record;
  v_grn record;
  v_transfer_sbu uuid;
  v_status text;
  v_transfer_status text;
  v_total_units integer;
  v_received_units integer;
  v_has_active_variance boolean;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'decide_grn_approval_atomic: action must be approve or reject';
  END IF;

  SELECT id, role, sbu_id, is_active INTO v_actor
    FROM public.profiles WHERE id = p_actor_id FOR SHARE;
  IF NOT FOUND OR COALESCE(v_actor.is_active, false) IS FALSE THEN
    RAISE EXCEPTION 'decide_grn_approval_atomic: active actor profile not found';
  END IF;
  IF v_actor.role IS DISTINCT FROM 'BU_MANAGER' THEN
    RAISE EXCEPTION 'decide_grn_approval_atomic: forbidden role';
  END IF;

  SELECT g.id, g.approval_status, g.transfer_request_id
    INTO v_grn
    FROM public.grns g
   WHERE g.id = p_grn_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'decide_grn_approval_atomic: GRN not found';
  END IF;

  SELECT sbu_id INTO v_transfer_sbu
    FROM public.transfer_requests
   WHERE id = v_grn.transfer_request_id
   FOR UPDATE;
  IF v_actor.sbu_id IS NULL OR v_actor.sbu_id IS DISTINCT FROM v_transfer_sbu THEN
    RAISE EXCEPTION 'decide_grn_approval_atomic: forbidden SBU';
  END IF;
  IF v_grn.approval_status IS DISTINCT FROM 'PENDING_APPROVAL' THEN
    RAISE EXCEPTION 'decide_grn_approval_atomic: GRN is no longer pending approval';
  END IF;

  v_status := CASE WHEN p_action = 'approve' THEN 'APPROVED' ELSE 'REJECTED' END;
  UPDATE public.grns
     SET approval_status = v_status,
         approved_by = p_actor_id,
         approved_at = now(),
         approval_notes = NULLIF(btrim(p_notes), ''),
         updated_at = now()
   WHERE id = p_grn_id;

  IF p_action = 'reject' THEN
    SELECT count(DISTINCT destination_unit_id)
      INTO v_total_units
      FROM public.transfer_line_items
     WHERE transfer_request_id = v_grn.transfer_request_id;

    SELECT count(DISTINCT unit_id), COALESCE(bool_or(has_variance), false)
      INTO v_received_units, v_has_active_variance
      FROM public.grns
     WHERE transfer_request_id = v_grn.transfer_request_id
       AND approval_status <> 'REJECTED';

    IF v_received_units = 0 THEN
      v_transfer_status := 'ISSUED';
    ELSIF v_received_units < v_total_units THEN
      v_transfer_status := 'PARTIALLY_RECEIVED';
    ELSIF v_has_active_variance THEN
      v_transfer_status := 'COMPLETED_WITH_VARIANCE';
    ELSE
      v_transfer_status := 'COMPLETED';
    END IF;

    UPDATE public.transfer_requests
       SET status = v_transfer_status, updated_at = now()
     WHERE id = v_grn.transfer_request_id;
  END IF;

  RETURN jsonb_build_object(
    'grn_id', p_grn_id,
    'status', v_status,
    'approved_by', p_actor_id,
    'approval_notes', NULLIF(btrim(p_notes), '')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_grn_atomic(uuid, uuid, date, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_grn_atomic(uuid, uuid, date, text, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.decide_grn_approval_atomic(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_grn_approval_atomic(uuid, uuid, text, text) TO service_role;

COMMIT;
