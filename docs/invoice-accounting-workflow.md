# Accounting edits before invoice issuance

Accounting may edit quantity and discount per unit or omit source lines, preview the result, and issue immediately. Sales/management review runs independently; rejection never changes invoice issuance, physical stock or the original order. An already issued invoice continues through the existing correction/cancellation flow.

- `POST /sales-invoices/preview` accepts optional `lineEdits`, requires `expectedFingerprint` for edits, recalculates money with Decimal, and writes nothing.
- `POST /sales-invoices/drafts` applies the same calculation, checks the fingerprint again, and requires a reason for an actual change. `requestId` identifies retries of the same operation. A different request cannot silently reuse an existing draft.
- Original/edited snapshots and review decisions are append-only `SalesWorkflowEvent` records. Notifications use the existing transactional outbox. Accounting-edit history itself uses the existing schema.
- The assigned salesperson (falling back to source creators when unassigned) can confirm. Managers with `sales.approve_order` can confirm/reject; rejection requires a reason and may follow sales confirmation. Warehouse recipients can view the difference. Read/review endpoints validate the document audience server-side.
- `GET /sales-invoices/:id/accounting-change` returns the comparison and allowed actions. `POST /sales-invoices/:id/accounting-change/review` checks the change ID and previous decision ID under a transaction lock.
- Issuance checks traceable accounting stock before contacting MISA and claims the invoice atomically by version. Review status never gates issuance. Physical warehouse documents are unchanged.
- Bulk issuance is owned by the backend worker, using the existing `QueueFactory`, `BackgroundJobsService` and `BackgroundJobRun`. The browser previews at most four documents concurrently and submits ONE batch request; it never loops over create/issue calls.
- `POST /sales-invoice-batches` commits the immutable source requests/provider fingerprint and mutable per-invoice checkpoints before enqueue. Owner + request ID makes submission idempotent. Pending committed runs are recovered every 30 seconds if web/Redis enqueue is interrupted.
- BullMQ queue `sales-invoice-issue` has global concurrency 1 across worker instances. `RedisSerialExecutor` also serializes MISA publishes from web and worker processes per account/series, with a renewable lease and shared spacing clock. HTTP provider calls have a 60-second timeout. Provider transaction IDs and database claims still protect retries.
- A worker restart resumes persisted RUNNING/PENDING items. Invoice IDs are saved before issuance; a crash after MISA success retries the SAME invoice and performs the existing status lookup. Successful items are never reset by a batch retry.
- Stop only cancels unstarted items. The in-flight invoice finishes. Retry increments the durable generation and resumes FAILED/CANCELLED items; stale queued generations are ignored. Current user permissions and provider environment/account/series are rechecked before every item. A changed target stops the batch instead of silently switching TEST/PRODUCTION.
- GET `/sales-invoice-batches` and `/:id` expose recent runs/progress; POST `/:id/stop` and `/:id/retry` operate on the owner's batch. History survives reload and browser closure. Accounting changes/review retain their independent workflow.
- Migration `20261022090000_sales_invoice_background_batch` adds the job type to the existing background-job enum; no new batch/queue tables or alternate worker framework are introduced. Apply migration and run the existing `start:worker` entry point.

Regression checks:

```
npm test -- --runInBand invoice-accounting-edits.spec.ts invoice-accounting-review.spec.ts accounting-inventory.preflight.spec.ts invoice-list-filters.spec.ts invoice-line-summary.spec.ts
node tmp/invoice-worker/check-workflow.cjs
node tmp/invoice-worker/check-redis.cjs
node tmp/invoice-worker/check-page.cjs
```

The interaction fixtures mock all invoice APIs. The Redis check uses an isolated `qa-invoice-*` queue, sends 100 dummy jobs through two competing workers, closes one worker mid-run and removes only its test queue/keys. It never creates/publishes a real invoice. Mobile controls use size S; the edit screen uses compact vertical rows and review uses the shared mobile list/footer.

## MISA PDF preview before issuance

- Internal `POST /sales-invoices/preview` remains a calculation/validation endpoint. It is not the MISA invoice document.
- `POST /sales-invoices/misa-preview` rebuilds the source with the accountant's edits and checks its fingerprint. `POST /sales-invoices/:id/misa-preview` renders frozen DRAFT/ISSUE_FAILED values, including adjustment reference fields.
- Both call the official MISA `POST /invoice/unpublishview` with the same `buildInvoicePayload` used for publication. No draft, invoice number, issuance record, notification, signature or publication is created by our preview flow. Mock mode explicitly reports that a real MISA preview is unavailable.
- Official contract: https://doc.meinvoice.vn/itg/Doc/ViewInvoiceUnPublish.html. MISA returns a PDF link valid for 30 seconds. The confirmation dialog's “Xem trước MISA” action opens a tab synchronously for Safari, requests a fresh link and navigates immediately. Failed requests close the placeholder and show an error. Batch preparation exposes this per invoice, without rendering hundreds of PDFs automatically.
- Verify: `npm test -- --runInBand invoice-misa-preview.spec.ts`; `node tmp/misa-preview/check-viewer.cjs`. These mock external calls; real MISA rendering and physical iPhone visual behavior still require integration/manual verification.

## Adjustment and replacement invoices ("Xử lý hóa đơn")
- Mirrors meInvoice: an effective invoice (ISSUED ORIGINAL, or ISSUED REPLACEMENT) offers "Lập HĐ điều chỉnh", "Lập HĐ thay thế", "Hủy hóa đơn". A chain handled by adjustment keeps adjusting; a chain handled by replacement keeps replacing (NĐ 70/2025). Only one unissued correction at a time.
- Info-only replacement (buyer, line names): `POST /sales-order-adjustments/from-invoice` creates the REPLACEMENT draft at once; amounts copied unchanged.
- Any qty/price change: the same endpoint creates a PENDING sales order adjustment (DCBH) carrying `invoiceCorrection` (mode, reason, agreement, buyer). A manager approves it (maker cannot); approval updates the order/warehouse and `createAdjustmentDrafts` builds the ADJUSTMENT or REPLACEMENT draft. Accounting cannot issue unapproved money changes.
- Issuing a REPLACEMENT (MISA `ReferenceType` 1): old invoice → `REPLACED`; its outstanding receivable is closed (payments stay on it) and the new invoice gets the remaining debt per old installment, delta added to the last / removed latest-due first. Blocked before MISA if the customer already paid more than the new total. No accounting-stock posting (same as adjustments). Issued replacements and replaced invoices cannot be cancelled.
- Register: each invoice stays on its own date; a replaced invoice gets a negative "ghi giảm" row on the replacement date, so past periods never change and any date range totals correctly.
- Production publish of adjustment/replacement stays blocked until `MISA_ADJUSTMENT_VERIFIED=1` after a TEST-environment check.
- Verify: `npx jest src/modules/sales/invoice-replacement.spec.ts`.
