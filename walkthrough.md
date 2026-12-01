# Security Summary

**Reviewed Files**: 5 (`server.ts`, `config.ts`, `agent.ts`, `package.json`, `README.md`)
**Issues Resolved**: 6

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Telegram Bot Access Control | `server.ts` | 380 | Telegram commands (`/status`, `/node`, `/remove`) and inline button callbacks were accepted from any Telegram user or chat without verifying `PROBE_CHAT_ID`. | High | Fixed | Added `isAuthorizedChat` check against `config.CHAT_ID` on all incoming Telegram messages and callback queries, and disabled polling when `PROBE_CHAT_ID` is unset. |
| Fail-Open API Authentication | `server.ts` | 711 | When `PROBE_AUTH_TOKEN` was empty, `isAuthorized()` returned `true` for all requests to `/report` and `/refresh_check/:node_id`, allowing unauthenticated node spoofing. | High | Fixed | Changed `isAuthorized()` to fail closed (`false`) whenever `PROBE_AUTH_TOKEN` is unset or missing, and normalized constant-time comparison with SHA-256 digests. |
| Unauthenticated Status Exposure | `server.ts` | 815 | `GET /` and `GET /health` returned all monitored node IDs, names, metrics, and Telegram configuration state without authentication. | High | Fixed | Removed node count and config metadata from `GET /health`; gated `GET /` JSON responses on Bearer authentication and replaced unauthenticated HTML node tables with an in-memory token verification form. |
| Public Interface Binding on VPS | `config.ts` | 29 | Server defaulted to `0.0.0.0:3000` everywhere, which would expose plaintext HTTP on public VPS interfaces if not firewalled. | Medium | Fixed | Bound VPS deployments to loopback `127.0.0.1` by default (customizable via `PROBE_SERVER_HOST`) while keeping `0.0.0.0:3000` in managed cloud environments (`K_SERVICE` / `APPLET_ID`). |
| Unbounded State & Payload Size | `server.ts` | 720 | `NODES` Map and `cpu_per_core` arrays had no upper bounds and accepted negative metric values, risking memory exhaustion. | Medium | Fixed | Added a `64kb` JSON body limit, non-negative numeric checks, a `512`-core cap per payload, control-character stripping on `name`, and a `1000`-node map limit. |
| Token Redaction & Agent Input Checks | `server.ts`, `agent.ts` | 79, 14 | Telegram API error logs could include `BOT_TOKEN` in URL strings, and `agent.ts` did not validate `PROBE_NODE_ID` or full URL syntax on startup. | Low | Fixed | Added `redactSecret()` around logged Telegram errors with a 35s request timeout, and validated `PROBE_NODE_ID` regex and `URL` protocol in `agent.ts`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Secrets & Credentials | `config.ts`, `agent.ts` | Tokens (`PROBE_BOT_TOKEN`, `PROBE_AUTH_TOKEN`, `PROBE_CHAT_ID`) are read strictly from server-side environment variables and never embedded in client code. |
| HTML & Message Rendering | `server.ts` | Server-side Telegram messages escape dynamic node names and IDs with `escapeHtml()`, and the web status table populates cells via `textContent` instead of raw HTML injection. |
| Transport Security | `agent.ts`, `README.md` | Agent enforces `https://` URLs by default unless `PROBE_ALLOW_HTTP=1` is explicitly set for encrypted WireGuard/private tunnels, and `README.md` documents non-root `systemd` isolation and `chmod 600 .env`. |
| Dependencies | `package.json`, `bun.lock` | `bun audit` checked all 109 installed packages with 0 reported vulnerabilities. |

## PoC Verification

### 1. Unauthorized Telegram Command / Node Removal
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Telegram Chat Authorization |
| Impact | High |
| Affected File | `server.ts:388` |
| Test Scenario | Telegram `Update` containing `/remove hk-01` or `callback_query` `remove_do:hk-01` from an attacker `chat.id` (`999999999`) different from `PROBE_CHAT_ID`. |

#### How It Was Fixed
Added `isAuthorizedChat(chatId)` verification comparing `String(chatId)` strictly against `config.CHAT_ID` before executing any command or callback query, and disabled Telegram polling entirely when `PROBE_CHAT_ID` is empty.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `handleTelegramUpdate(update)` receives `update.message` or `update.callback_query`. | Enters handler |
| 2 | Calls `isAuthorizedChat(chatId)` (`server.ts:327`), which returns `false` when `chatId !== config.CHAT_ID` or `config.CHAT_ID` is empty. | Authorization fails |
| 3 | Handler returns immediately (`server.ts:392`, `server.ts:471`) without reading `NODES`, mutating state, or sending a reply. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Only the configured `PROBE_CHAT_ID` can query node status or trigger node removal via Telegram.

### 2. Unauthenticated Node Reporting & Status Enumeration
#### Summary
| Field | Value |
|---|---|
| Issue Type | Fail-Open Token Check & Unauthenticated Status Endpoint |
| Impact | High |
| Affected File | `server.ts:711`, `server.ts:815` |
| Test Scenario | Unauthenticated `POST /report` (both when `PROBE_AUTH_TOKEN` is unset and with an invalid Bearer token) and `GET /` with `Accept: application/json` without a valid Bearer token. |

#### How It Was Fixed
Removed the empty-token bypass in `isAuthorized()` so missing or mismatched tokens always fail closed with `401`, and gated `GET /` JSON and rendered node tables behind Bearer token verification.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request hits `POST /report`, `GET /refresh_check/:node_id`, or `GET /` (`Accept: application/json`). | Enters Express route |
| 2 | `isAuthorized(req.header("authorization"))` (`server.ts:711`) checks `if (!config.AUTH_TOKEN \|\| !authHeader) return false;` and runs `crypto.timingSafeEqual` on SHA-256 digests. | Rejects missing/invalid token |
| 3 | Express immediately responds with HTTP `401` without reading or writing `NODES`. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Neither node telemetry ingestion nor node status readout is accessible without a valid `PROBE_AUTH_TOKEN`.
