
# J.A.R.V.I.S. MAIN BOT

Main WhatsApp bot worker for J.A.R.V.I.S. MOVIE CENTER.

## Architecture

- GitHub Actions worker
- Supabase session persistence
- GitHub OIDC authorization
- Verified repository policy
- Worker lease and heartbeat
- Graceful shutdown
- No persistent Railway Main Bot process

## Requirements

- Node.js 22
- Supabase project
- GitHub Actions with OIDC permission
- Verified GitHub repository

## Install

npm install

## Typecheck

npm run typecheck

## Build

npm run build

## Start

npm start

## Security

Never commit:

- Supabase Service Role Key
- WhatsApp session encryption key
- WhatsApp credentials
- GitHub OIDC tokens

Session encryption and decryption are handled by the Supabase Edge Function.

## Execution

The scheduled workflow runs every six hours.

Each worker run has a maximum configured execution window of 345 minutes.
The worker renews its lease every 60 seconds and releases it during shutdown.
