# Firestore Security Specification (`security_spec.md`)

## 1. Data Invariants & Master Source of Truth

1. **Master Gate (`/boards/{boardId}` & `/boards/{boardId}/members/{memberUid}`)**:
   - All board subcollections (`cards`, `unassigned_trs`, `settings`) require either `isAdmin()` or an active `BoardMember` document at `/boards/{boardId}/members/$(request.auth.uid)` with `active == true`, plus `request.auth.token.email_verified == true`.
   - Parent board `/boards/{boardId}` MUST exist (`exists(...)`) before creating any child resource (`cards`, `unassigned_trs`, `members`, `settings`, `admin_secrets`).
2. **Admin Isolation (`/admins/{adminUid}`, `/boards/{boardId}/admin_secrets/{secretId}`)**:
   - Only `isAdmin()` (explicitly `request.auth.token.email_verified == true && request.auth.token.email == 'erling_bonilla@yahoo.com.mx'` or active doc at `/admins/$(request.auth.uid)`) may read/write `/admins` or `/admin_secrets`.
   - Non-admin members NEVER have access to user PINs/passwords (`admin_secrets`). `BoardMember` and `BoardConfig.roster` NEVER store emails, phones, or passwords (PII Isolation).
3. **Strict Identity & Immutability**:
   - On creation of `Board`, `BoardCard`, `UnassignedTr`, `BoardConfig`, and `AdminUserCredentials`, `ownerId == request.auth.uid`.
   - On update, `ownerId`, `boardId`, and `createdAt` are strictly immutable (`incoming().ownerId == existing().ownerId`, `incoming().boardId == existing().boardId`, `incoming().createdAt == existing().createdAt`).
4. **Temporal Integrity**:
   - `createdAt == request.time` on `create`.
   - `updatedAt == request.time` on `create` and `update`.
5. **Terminal State Locking**:
   - Once a `BoardCard` reaches `status == 'completed'`, regular board members CANNOT update it (`existing().status != 'completed' || isAdmin()`). Only an Admin can override or reopen a completed card.
6. **Bounded Strings, Lists & Path Variable Hardening**:
   - Every path ID (`boardId`, `cardId`, `trId`, `memberUid`, `configId`, `secretId`, `adminUid`) must satisfy `isValidId(id)` (`^[a-zA-Z0-9_\-]+$`, max 128 chars).
   - Every `list` field is bounded by `.size() <= MAX` and checks element type when non-empty (`size() == 0 || list[0] is ...`).
   - Every `string` field checks `.size()` bounds.

---

## 2. The "Dirty Dozen" Adversarial Payloads

| # | Attack Vector | Collection / Operation | Expected Result |
|---|---|---|---|
| 1 | **Unauthenticated Read/Write**: Call `getDoc`/`setDoc` without Firebase Auth (`auth == null`) | `/boards/tablero_st/cards/card_1` | `PERMISSION_DENIED` |
| 2 | **Unverified Email Admin Spoof**: Token has `email: "erling_bonilla@yahoo.com.mx"` and `email_verified: false` | `/boards/tablero_st` (`create`/`write`) | `PERMISSION_DENIED` |
| 3 | **Shadow / Ghost Field Injection**: Valid `BoardCard` payload plus extra `"isAdminOverride": true` | `/boards/tablero_st/cards/card_shadow` (`create`) | `PERMISSION_DENIED` (`hasOnly` rejects ghost key) |
| 4 | **Identity Spoofing on Create**: User `uid_a` creates `BoardCard` with `ownerId: "uid_b"` | `/boards/tablero_st/cards/card_spoof` (`create`) | `PERMISSION_DENIED` |
| 5 | **Orphaned Card (Missing Parent)**: Create `BoardCard` inside non-existent `/boards/ghost_board/cards/card_1` | `/boards/ghost_board/cards/card_1` (`create`) | `PERMISSION_DENIED` (`exists()` fails) |
| 6 | **Client Timestamp Forgery**: Create `UnassignedTr` with `createdAt: "2020-01-01T00:00:00Z"` instead of `serverTimestamp()` | `/boards/tablero_st/unassigned_trs/trq_1` (`create`) | `PERMISSION_DENIED` (`request.time` mismatch) |
| 7 | **ID Poisoning / Oversized Path ID**: Write document with 200-char ID or invalid characters `card$bad` | `/boards/tablero_st/cards/card$bad` (`create`) | `PERMISSION_DENIED` (`isValidId` rejects) |
| 8 | **Terminal State Bypass**: Non-admin member updates a `BoardCard` whose `existing().status == 'completed'` back to `'picking'` | `/boards/tablero_st/cards/card_done` (`update`) | `PERMISSION_DENIED` |
| 9 | **Privilege Escalation on Member Role**: Regular member updates their own `/boards/tablero_st/members/{uid}` to `role: "master"` | `/boards/tablero_st/members/uid_member` (`update`) | `PERMISSION_DENIED` |
| 10 | **PII / Secret Exfiltration**: Non-admin member attempts `get`/`list` on `/boards/tablero_st/admin_secrets/user_pins` | `/boards/tablero_st/admin_secrets/user_pins` (`get`) | `PERMISSION_DENIED` |
| 11 | **Denial of Wallet / Unbounded Array Poisoning**: Create `BoardCard` with `labels` array of 50 strings (limit 15) or `client` string > 200 chars | `/boards/tablero_st/cards/card_big` (`create`) | `PERMISSION_DENIED` |
| 12 | **Unscoped List Query**: Non-member queries `/boards/tablero_st/cards` without active membership, or queries across different `boardId` | `/boards/tablero_st/cards` (`list`) | `PERMISSION_DENIED` |
