# Changelog

All notable changes to the AIOTIC MCP server (`@aiotic/mcp`). The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).
Dates are release dates. Every version carries the edition of the
[AIOTIC Integrator Guide](https://developers.aiotic.ai) that was current when it was released; the release notes name
the revision. The hosted endpoint `https://mcp.aiotic.ai/mcp` always serves the latest revision.

## Unreleased

## 0.4.1 — 2026-12-18

### Changed

- The instructions a client reads on connect list the key facts of the contracts as they are now: what the statuses
  409 and 504 of a receive endpoint say with `success: false` and an `error` text, that `SEND_UNCONFIRMED` means "look
  the order up in your ERP before you send again", that `request_id` is the idempotency key of a delivery to your ERP
  and not of an upload, that `review_notes` stay on an order after edits and sends, that `result` does not have an
  operator's corrections, and that a bulk sync removes every record it does not contain. They no longer say that master
  data is never sent as a complete set. The facts are part of the data the package carries (`key_facts` in
  `data/meta.json`) and are the same as in the guide's `llms.txt`.
- The guide that the package carries describes Python SDK 0.3.0 as released.

### Fixed

- Section links in the results of `search_guide` now lead to the heading on the website. About one in nine did not:
  headings that start with a digit, and headings with a dash, an arrow or a status badge, got a fragment that the site
  does not have.
- The greeting named the edition of the guide as "vrevision" followed by its number. It now reads
  "AIOTIC Integrator Guide, revision" and the number.

## 0.4.0 — 2026-12-17

### Changed

- The API document and the guide that the package carries describe the additions of December 2026: review notes and
  explanations on an order, a `code` on every refusal of `POST /erp/send`, the `unit` of a product, `line_id`, and the
  statuses 409 and 504 that an ERP receive endpoint can answer with `success: false`, each with its own example in
  `get_endpoint`. Corrected: what `article_number`
  holds on a line that could not be resolved, and that `result` does not have an operator's changes.

### Removed

- The processing webhook from the API document. AIOTIC does not call it, so `get_endpoint` no longer knows
  `processingCompleted`.

## 0.3.0 — 2026-11-18

### Changed

- The API document and the guide that the package carries describe the additions of November 2026: bulk sync of
  customers, products and customer item mappings, `source_updated_at` with its sort, an order's files and e-mail,
  temporary refusals from the ERP receive endpoint, and the corrected rules for uploads and for answers without a
  boolean `success`. `list_endpoints`, `get_endpoint`, `get_schema` and `search_guide` answer from them.
- `upsert_customer` requires `data.name`, as the API does: a customer without a name is refused there with 422.
- The description of `upload_order` says that a `request_id` which already exists restarts the processing of that
  order, and that a tenant without direct uploads answers 409.

## 0.2.1 — 2026-10-05

### Fixed

- The release workflow handed npm the packed file as `package/<file>`, a path npm reads as a GitHub repository, so
  0.2.0 never reached npm. The path now starts with `./`. The server is the one of 0.2.0, unchanged; 0.2.1 is the first
  version on npm.

### Changed

- The author contact in the package metadata is `dev@aiotic.ai`.

## 0.2.0 — 2026-10-05

First release on npm: `npx -y @aiotic/mcp`. Verified against AIOTIC API 1.0.0.

### Added

- **Docs mode** (the default, no keys): `search_guide`, `get_page`, `list_pages`, `list_endpoints`, `get_endpoint`,
  `get_schema`, `get_example` and `get_status_lifecycle` answer from the guide and the public OpenAPI document that
  ship inside the package. Nothing is fetched at run time.
- **Tenant mode** (opt-in, stdio only): with `AIOTIC_BASE_URL` and `AIOTIC_API_KEY` in the environment the server adds
  read tools for your own test tenant or the mock: `tenant_health`, `get_order_status`, `list_orders`,
  `get_order_group`, `list_rejected_emails`, `get_customer`, `search_customers`, `list_products`, `get_product` and
  `list_customer_products`. Write tools need `AIOTIC_MCP_ALLOW_WRITES=true`; deletes and `send_order_to_erp` need
  `AIOTIC_MCP_ALLOW_DANGEROUS=true` as well, plus `confirm: true` in the call. Keys are read from the environment
  only and are removed from everything the server returns.
- **Streamable HTTP transport** (`--http <port>`, docs mode only) for running the server yourself: it refuses to start
  when any tenant variable is set, limits requests per client address and can keep a usage log, a blocklist and
  allow-lists for the `Host` and `Origin` headers.
