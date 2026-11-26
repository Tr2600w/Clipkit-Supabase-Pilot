# Supabase Pilot setup

This Pilot keeps business records online while captures, logos, generated PDFs, and export history stay on the device that created them.

## 1. Create the Supabase project

1. Create a project named `clipkit-pilot` and choose the Singapore region.
2. In Authentication settings, disable public email sign-up.
3. In Authentication → Users, create the owner account and mark its email confirmed.
4. Open SQL Editor, paste all of [`supabase/schema.sql`](../supabase/schema.sql), and run it once.

The schema creates workspace/member tables, normalized ClipKit tables, Row Level Security policies, and a bootstrap function. It deliberately creates no `DELETE` policy because the Pilot uses soft delete.

## 2. Connect ClipKit

1. Open ClipKit → Settings → Supabase Cloud Pilot.
2. Copy the Project URL from Supabase project settings.
3. Copy only the Publishable Key, which starts with `sb_publishable_`.
4. Enter workspace name `ClipKit`, then choose **บันทึกการเชื่อมต่อ**.
5. Sign in with the owner email and password.

Never paste a secret key or `service_role` key into ClipKit. The browser stores only the Project URL, publishable key, workspace ID, and Supabase user session. Access to rows is enforced by RLS.

## 3. Migrate the first device

1. Create and inspect a ZIP backup first.
2. Return to Settings → Supabase Cloud Pilot.
3. Check the backup confirmation box.
4. Choose **ย้ายข้อมูลเครื่องนี้ขึ้น Cloud** and wait for every table to finish.
5. Refresh once and confirm project counts, publication names, PR values, and news records.

The migration is blocked while a local migration or integrity warning is unresolved. Upload order is projects → platforms → publications → rates → news → audit events, in batches of 100.

After migration, online edits sync to Supabase. When offline, cloud business records are view-only. If another device has changed the same record version, ClipKit stops the upload and asks for a Cloud refresh instead of silently overwriting it.

## 4. Open on another device

1. Open the same deployed ClipKit URL.
2. Enter the same Project URL and Publishable Key.
3. Sign in with the same owner account.
4. Choose **Refresh จาก Cloud** if data is not pulled automatically.

Business data will appear. Local-only files will show that they are available only on the device where they were created. Move those files with a verified ClipKit ZIP backup when they are needed on another device.

## Pilot boundaries

- One owner account; workspace roles are present for later expansion.
- Public sign-up is disabled.
- No realtime subscriptions.
- No captures, logos, or PDFs in Supabase Storage.
- Google Sheets integration is unchanged.
- Deleted records are retained as soft-deleted records; permanent purge is unavailable through browser RLS.
- Audit events are retained by the schema; any 365-day cleanup should be performed later by a trusted server-side scheduled job, not by the browser.
