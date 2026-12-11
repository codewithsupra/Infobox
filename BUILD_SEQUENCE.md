# VibeMail Engine — Build Sequence

Units are built in order. Each unit must meet its "Verified when" condition before the next one starts.

1. **Provider abstraction interface**
   Verified when: TypeScript compiles clean and the interface defines all required methods.

2. **Gmail OAuth layer with token persistence listener**
   Verified when: OAuth completes, tokens are stored, and refresh works without mismatch.

3. **Sync and read layer**
   Verified when: the initial sync fetches 50 messages and the objects match the contract model.

4. **Pub/Sub webhook receiver**
   Verified when: a notification fetches the correct delta through the history ID.

5. **Send layer**
   Verified when: a message sends successfully through Gmail for an authenticated user.

6. **Vercel API function entry points**
   Verified when: all four endpoints respond correctly in local preview.

7. **Integration tests**
   Verified when: the full suite passes with no skipped tests against live Supabase.
