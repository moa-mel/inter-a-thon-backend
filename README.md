# SplitFlow AI — full-stack hackathon starter

An AI-assisted payment allocation prototype with:
- Natural-language payment instructions (Gemini structured JSON output)
- Deterministic validation (totals, duplicate recipients, recipient details, business rules)
- Human approval before mock execution
- Next.js frontend + NestJS API + PostgreSQL/Prisma

> **Important:** This is a hackathon/demo starter. Transfers are simulated; no money moves.
> Do not deploy with real banking details or real payment rails without security review,
> authentication/authorization, provider integration, idempotency, audit logging and compliance work.

## Stack
- Frontend: Next.js App Router, TypeScript, Tailwind CSS
- Backend: NestJS, Prisma, PostgreSQL
- AI: Google Gemini via `@google/genai`
- Retrieval: SIE integration adapter boundary + local fallback for development

## 1. Requirements
- Node.js 20+
- PostgreSQL 15+
- Gemini API key
- Superlinked SIE account/API credentials for the hackathon integration

## 2. Configure backend

```bash
cd backend
cp .env.example .env
# Set DATABASE_URL, GEMINI_API_KEY, GEMINI_MODEL and SIE_* values
npm install
npx prisma generate
npx prisma migrate dev --name init
npm run start:dev
```

API listens on http://localhost:4000/api.

The backend includes a development demo business ID (`demo-business`). This is NOT authentication.
Do not expose the API publicly as-is.

## 3. Configure frontend

In another terminal:

```bash
cd frontend
cp .env.local.example .env.local
npm install
npm run dev
```

Open http://localhost:3000.

## 4. Demo flow
1. Add recipients on the Recipients tab.
2. Enter an instruction such as:

   `I received 5000 dollars. Pay delivery 20000, allocate 40% to my business,
   30% to John Partner and the rest to ABC Supplies.`

3. The API asks Gemini to parse the request into structured data.
4. It resolves recipients (exact match first; retrieval suggestions are not silently trusted).
5. The validation engine checks recipient ambiguity, duplicate recipients, account details,
   allocation totals and configured business rules.
6. Review the payment draft and explicitly approve it.
7. Execute mock transfers and inspect transaction history.

## 5. SIE integration

`backend/src/sie/sie.service.ts` is deliberately an adapter boundary. SIE Serverless API
contracts and model names can change; this project does not guess an undocumented endpoint
or pretend that local matching is SIE. The starter runs in `SIE_MODE=local` by default.

For the hackathon submission:
- Set `SIE_MODE=serverless`.
- Implement `rerank()` using the current endpoint, authentication and response schema from
  your Superlinked workspace/docs.
- Store recipient/business-rule documents in SIE and retrieve them for recipient resolution
  and agreement/rule context.
- Keep deterministic validation in the backend even when SIE retrieval is enabled.

The `SIEService` returns ranked candidates. The agent requires user confirmation if the
best match is not an exact name/alias match or if confidence is insufficient.

## 6. API overview

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/recipients` | Create recipient |
| GET | `/api/recipients` | List recipients |
| POST | `/api/agent/drafts` | Parse instruction and create draft |
| GET | `/api/payments/:id` | Get draft and lines |
| POST | `/api/payments/:id/approve` | Approve a valid draft |
| POST | `/api/payments/:id/execute` | Execute approved mock transfers |

All requests use `x-business-id: demo-business` in this prototype.

## 7. Known prototype limitations
- Demo business header is not authentication.
- Bank account fields are illustrative and should be masked/encrypted in a real system.
- SIE serverless call must be completed against the exact API contract for your account.
- Gemini output is treated as untrusted input and validated server-side.
- Mock execution is a database transaction, not a bank transfer.
- Production execution should use an outbox/queue and provider idempotency keys.
