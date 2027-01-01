# Inbox (I1: WhatsApp via Meta)

Status: I1 built (2027-01-02). Next: email and SMS replies, then AI suggested replies (Zyva's AI by default or the business's own OpenAI, Anthropic or Google key, always approved by staff), then MCP.

## What it does
- Customers who message the business's WhatsApp number appear in **Inbox** (main menu, below Overview), one conversation per customer and channel.
- Staff reply with free text within 24 hours of the customer's last message (Meta's rule). After that the composer offers the business's approved WhatsApp templates, sent through the normal `POST /messages` path.
- Conversations can be assigned to an active member, resolved and reopened. Replying takes an unassigned conversation. A new customer message reopens a resolved one.
- The thread shows every WhatsApp message with that customer, including template and campaign messages sent elsewhere, with sent, delivered and read ticks.
- The menu shows the number of conversations with unread messages.

## Security: verified WhatsApp numbers
Customer messages are routed by phone-number ID, so a workspace must prove it controls the number:
- Saving WhatsApp credentials asks Meta (`GET /{phone-number-id}` with that workspace's token). Only a token with access to that number succeeds; then `ChannelConfig.verifiedAt` is set. It is checked again whenever the number or token changes.
- A partial unique index (`ChannelConfig_one_verified_whatsapp_number`) allows one active, verified workspace per number. A second workspace can save the number but stays unverified (`verifyError: WHATSAPP_NUMBER_IN_USE`).
- Messages to a number no workspace has verified are not kept. STOP replies still withdraw consent as before, in every workspace that uses the number.
- A workspace configured before this change is unverified until it saves its WhatsApp channel again (Integrations → Messaging channels). Sending is unaffected.

## Data
- `Conversation`: organisation, customer, channel, status (OPEN / RESOLVED), assignee, unread count, last message time, last customer message time (the 24-hour window), resolved time. Row-level security like every tenant table.
- `Message.direction` (OUTBOUND default, INBOUND) and `Message.conversationId`; inbound messages have status `RECEIVED`. `toAddress` is the customer's address in both directions.
- Inbound messages from an unknown number create a prospect customer (source "WhatsApp", the WhatsApp profile name as the name).
- Media is not downloaded yet: an image or document is kept as a label like `[image]` with its caption.

## API
`/organisations/{id}/inbox/…`, behind the `messaging` feature (no new feature key):
- `GET conversations` (status, view: all / mine / unassigned, q, cursor), `GET counts`, `GET conversations/{id}`: any member.
- `POST conversations/{id}/messages`, `PATCH conversations/{id}`, `POST conversations/{id}/read`: need `records.write`.
- 409 codes: `WHATSAPP_WINDOW_CLOSED`, `MESSAGE_BLOCKED` (consent withdrawn), `CHANNEL_NOT_SET_UP`, `ASSIGNEE_NOT_MEMBER`, `INBOX_CHANNEL_UNSUPPORTED`. 404 `CONVERSATION_NOT_FOUND` for other workspaces' conversations.
- Replies are queued (`message.send` job). The worker checks consent and the window again at send time and sends at most once.
- Audit: `conversation.replied`, `conversation.assigned`, `conversation.resolved`, `conversation.reopened`; `customer.created` (via WhatsApp message). Message text is never written to the audit log.
- The platform's "messages this month" usage counts outbound messages only.

## Migration and rollback
- `20270102150000_whatsapp_inbox`: additive. Existing messages become OUTBOUND; existing WhatsApp channels start unverified.
- Rollback: `packages/database/sql/rollback/20270102150000_whatsapp_inbox.sql` deletes conversations and inbound messages (outbound stay). Postgres can't drop an enum value, so `RECEIVED` stays unused, and the migration adds it with `IF NOT EXISTS` so it can be applied again. Tested: apply, roll back, apply.

## Not yet
- Live updates: the page refreshes every 15 seconds while visible.
- Email and SMS replies; media; notes between staff; canned replies; AI suggested replies.
- The customer page's message list also shows inbound messages now, with status "Received".
