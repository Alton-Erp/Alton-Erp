import { createClient } from 'npm:@supabase/supabase-js@2'

import { handleV2 } from './handler.ts'

const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
  auth: { persistSession: false, autoRefreshToken: false },
})
const companyGuid = '7e591c08-ef40-4a21-bff2-3b1a20b26ad8'

Deno.serve((request) => handleV2(request, Deno.env.get('TALLY_CONNECTOR_HASHES') ?? '', async (nonce, timestamp, body) =>
  admin.rpc('tally_v2_transfer', { p_guid: companyGuid, p_nonce: nonce, p_timestamp: timestamp, p_request: body })))
