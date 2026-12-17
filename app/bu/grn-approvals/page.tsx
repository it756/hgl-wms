"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import PageHeader from "@/components/PageHeader";

interface ApprovalGrn {
  id: string;
  transfer_request_id: string;
  received_by: string;
  date_received: string;
  condition_notes: string | null;
  has_variance: boolean;
  approval_status: string;
  created_at: string;
  transfer_requests: {
    id: string;
    reference_number: string;
    sbus: { name: string; code: string } | null;
    sbu_units: { name: string; code: string } | null;
  };
  grn_line_items: {
    id: string;
    product_id: string;
    issued_quantity: number;
    quantity_received: number;
    variance_notes: string | null;
    products: { name: string; sku: string; unit_of_measure: string } | null;
  }[];
}

interface GrnDocument {
  id: string;
  file_name: string;
  document_label: string | null;
  mime_type: string;
  url: string | null;
}

export default function GrnApprovalsPage() {
  const [grns, setGrns] = useState<ApprovalGrn[]>([]);
  const [selected, setSelected] = useState<ApprovalGrn | null>(null);
  const [documents, setDocuments] = useState<GrnDocument[]>([]);
  const [notes, setNotes] = useState("");
  const [loading, setLoading] = useState(true);
  const [photosLoading, setPhotosLoading] = useState(false);
  const [photoLoadFailed, setPhotoLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const photoRequestId = useRef<string | null>(null);

  async function loadQueue() {
    const token = localStorage.getItem("access_token");
    const response = await fetch("/api/bu/grn-approvals", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load GRN approvals");
    setGrns(data as ApprovalGrn[]);
  }

  useEffect(() => {
    let active = true;
    const token = localStorage.getItem("access_token");
    fetch("/api/bu/grn-approvals", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load GRN approvals");
        if (active) setGrns(data as ApprovalGrn[]);
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(cause instanceof Error ? cause.message : "Could not load GRN approvals");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function inspect(grn: ApprovalGrn) {
    photoRequestId.current = grn.id;
    setSelected(grn);
    setDocuments([]);
    setPhotoLoadFailed(false);
    setNotes("");
    setError(null);
    setSuccess(null);
    setPhotosLoading(true);
    try {
      const token = localStorage.getItem("access_token");
      const response = await fetch(
        `/api/documents?transaction_type=grn&transaction_id=${encodeURIComponent(grn.id)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load GRN photos");
      if (photoRequestId.current !== grn.id) return;
      setDocuments(
        (data as GrnDocument[]).filter((document) => document.document_label === "Parcel photo"),
      );
    } catch (cause: unknown) {
      if (photoRequestId.current === grn.id) {
        setPhotoLoadFailed(true);
        setError(cause instanceof Error ? cause.message : "Could not load GRN photos");
      }
    } finally {
      if (photoRequestId.current === grn.id) setPhotosLoading(false);
    }
  }

  async function decide(action: "approve" | "reject") {
    if (!selected) return;
    if (
      action === "approve" &&
      (photosLoading ||
        photoLoadFailed ||
        documents.length === 0 ||
        documents.some((document) => !document.url))
    ) {
      setError("Load the GRN parcel photos before approving this receipt.");
      return;
    }
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const token = localStorage.getItem("access_token");
      const response = await fetch("/api/bu/grn-approvals", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ grn_id: selected.id, action, notes }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not record GRN decision");
      setSuccess(
        action === "approve"
          ? "GRN approved. Received quantities now count toward station stock."
          : "GRN rejected. Station stock is unchanged; Unit Staff can submit a corrected GRN.",
      );
      photoRequestId.current = null;
      setSelected(null);
      setDocuments([]);
      await loadQueue();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not record GRN decision");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex w-full flex-col gap-6 text-slate-800">
      <PageHeader
        title="GRN Approval Queue"
        description="Review received quantities, condition and variance notes, and parcel photos before station stock is updated."
      />

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {error}
        </div>
      )}
      {success && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
        >
          {success}
        </div>
      )}

      {loading ? (
        <p className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Loading GRNs awaiting approval…
        </p>
      ) : grns.length === 0 ? (
        <p className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          No GRNs are awaiting your approval.
        </p>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
          <section aria-label="Pending GRNs" className="space-y-3">
            {grns.map((grn) => (
              <button
                type="button"
                key={grn.id}
                onClick={() => void inspect(grn)}
                className={`w-full rounded-xl border bg-white p-4 text-left transition hover:border-primary ${
                  selected?.id === grn.id
                    ? "border-primary ring-2 ring-primary/15"
                    : "border-slate-200"
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-mono text-sm font-bold text-slate-900">
                      {grn.transfer_requests.reference_number}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {grn.transfer_requests.sbus?.name ?? "SBU"} ·{" "}
                      {grn.transfer_requests.sbu_units?.name ?? "Unit"} ·{" "}
                      {new Date(grn.date_received).toLocaleDateString()}
                    </p>
                  </div>
                  <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] font-bold uppercase text-amber-800">
                    {grn.has_variance ? "Variance" : "Review"}
                  </span>
                </div>
                <p className="mt-3 text-xs text-slate-500">
                  {grn.grn_line_items.length} item(s) · Submitted{" "}
                  {new Date(grn.created_at).toLocaleString()}
                </p>
              </button>
            ))}
          </section>

          {selected ? (
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
                <div>
                  <h2 className="font-mono text-lg font-bold text-slate-900">
                    {selected.transfer_requests.reference_number}
                  </h2>
                  <p className="mt-1 text-xs text-slate-500">
                    {selected.transfer_requests.sbus?.name ?? "SBU"} ·{" "}
                    {selected.transfer_requests.sbu_units?.name ?? "Unit"}
                  </p>
                </div>
                <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] font-bold uppercase text-amber-800">
                  Awaiting approval
                </span>
              </div>

              <h3 className="mt-5 text-xs font-bold uppercase tracking-wide text-slate-500">
                Received quantities
              </h3>
              <div className="mt-2 divide-y divide-slate-100">
                {selected.grn_line_items.map((line) => (
                  <div key={line.id} className="py-3">
                    <div className="flex flex-wrap justify-between gap-2 text-sm">
                      <span className="font-semibold text-slate-800">
                        {line.products?.name ?? "Product"}
                        {line.products?.sku ? ` (${line.products.sku})` : ""}
                      </span>
                      <span className="font-mono text-xs text-slate-600">
                        Issued {line.issued_quantity} · Received {line.quantity_received}{" "}
                        {line.products?.unit_of_measure ?? "units"}
                      </span>
                    </div>
                    {line.variance_notes && (
                      <p className="mt-1 text-xs text-amber-800">
                        Variance note: {line.variance_notes}
                      </p>
                    )}
                  </div>
                ))}
              </div>

              {selected.condition_notes && (
                <div className="mt-4 rounded-lg bg-slate-50 p-3">
                  <h3 className="text-[11px] font-bold uppercase text-slate-500">
                    Condition notes
                  </h3>
                  <p className="mt-1 whitespace-pre-wrap text-sm text-slate-700">
                    {selected.condition_notes}
                  </p>
                </div>
              )}

              <div className="mt-5">
                <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500">
                  Parcel photos
                </h3>
                {photosLoading ? (
                  <p className="mt-2 text-sm text-slate-500">Loading signed photo links…</p>
                ) : documents.length === 0 ? (
                  <p className="mt-2 text-sm text-slate-500">No parcel photos are available.</p>
                ) : (
                  <div className="mt-2 grid grid-cols-2 gap-3">
                    {documents.map((document) =>
                      document.url ? (
                        <a
                          key={document.id}
                          href={document.url}
                          target="_blank"
                          rel="noreferrer"
                          className="block overflow-hidden rounded-lg border border-slate-200"
                        >
                          <Image
                            src={document.url}
                            alt={`Parcel photo: ${document.file_name}`}
                            width={500}
                            height={360}
                            unoptimized
                            className="h-36 w-full object-cover"
                          />
                          <span className="block truncate px-2 py-1 text-[11px] text-slate-600">
                            {document.file_name}
                          </span>
                        </a>
                      ) : null,
                    )}
                  </div>
                )}
              </div>

              <label className="mt-5 block text-xs font-bold text-slate-600">
                Decision notes
                <textarea
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  rows={3}
                  maxLength={2000}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal focus:border-primary focus:outline-none"
                  placeholder="Optional notes for the submitter"
                />
              </label>

              <div className="mt-4 flex flex-wrap justify-end gap-3">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void decide("reject")}
                  className="rounded-lg border border-rose-300 px-4 py-2 text-sm font-bold text-rose-700 disabled:opacity-50"
                >
                  Reject
                </button>
                <button
                  type="button"
                  disabled={
                    saving ||
                    photosLoading ||
                    photoLoadFailed ||
                    documents.length === 0 ||
                    documents.some((document) => !document.url)
                  }
                  onClick={() => void decide("approve")}
                  className="rounded-lg bg-primary px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
                >
                  {saving ? "Saving…" : "Approve GRN"}
                </button>
              </div>
            </section>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
              Select a GRN to review its quantities, notes, and parcel photos.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
