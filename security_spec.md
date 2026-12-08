# Security Specification — Mon Cahier Shared Study Workspace

## 1. Data Invariants
1. User PII (`email`) exists ONLY in `/users/{userId}` and is readable/writable strictly by `request.auth.uid == userId`.
2. Study rooms (`/rooms/{roomId}`) contain NO PII and enforce `memberUids.size() <= 5`.
3. `list` on `/rooms` is strictly restricted to documents where `request.auth.uid in resource.data.memberUids`.
4. All subcollections (`/members`, `/lessons`, `/qcms`, `/attempts`) apply the Master Gate using `get(/databases/$(database)/documents/rooms/$(roomId)).data.memberUids` to verify live membership.
5. `attempts/{attemptUserId}` can only be created/updated when `attemptUserId == request.auth.uid` and `incoming().userId == request.auth.uid`.
6. Once a QCM attempt reaches terminal state `submitted == true`, subsequent updates by the student are blocked unless resetting explicitly is disallowed (terminal lock on `submitted == true`).
7. All `createdAt` / `updatedAt` timestamps must equal `request.time`.

## 2. Dirty Dozen Malicious Payloads (All Must Fail with PERMISSION_DENIED)
1. Unauthenticated read on `/users/{uid}`.
2. Unverified email user writing to `/rooms/{roomId}`.
3. Spoofed `ownerId` on `/rooms/{roomId}` create (`ownerId != request.auth.uid`).
4. Shadow field injection (`isAdmin: true`) on `/rooms/{roomId}` or `/users/{uid}` create.
5. Oversized `roomId` (> 128 chars or invalid chars) to test ID Poisoning Guard.
6. Client-forged `createdAt` timestamp not equal to `request.time`.
7. Blanket list query on `/rooms` by a non-member attempting to enumerate rooms.
8. Non-member attempting to add someone else's UID during `Join` action (`incoming().memberUids` adds stranger UID).
9. Non-member attempting to read `/rooms/{roomId}/lessons/{lessonId}` or `/qcms/{qcmId}`.
10. Member A attempting to overwrite Member B's QCM attempt at `/rooms/{roomId}/qcms/{qcmId}/attempts/{memberB}`.
11. Modifying immutable fields (`roomId`, `createdBy`, `createdAt`) on a `LessonCahier` update.
12. Mutating a `QcmAttempt` after `submitted == true` terminal state lock.
