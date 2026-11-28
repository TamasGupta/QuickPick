import { NextResponse } from 'next/server';
import { toE164 } from '@/lib/phone';
import { generateOtp, storeOtp } from '@/lib/otp';
import { sendTextMessage, getEvolutionConfig } from '@/lib/evolution';
import { authRatelimit } from '@/lib/rateLimit';
import { withApiLogging } from '@/lib/apiLogger';
import { createServiceSupabase } from '@/lib/supabase/server';

const TEST_PHONE_PREFIX = "+91987654321";
const ADDITIONAL_TEST_PHONES = ["+919000000001"];

function isTestPhone(phone: string): boolean {
  return phone.startsWith(TEST_PHONE_PREFIX) || ADDITIONAL_TEST_PHONES.includes(phone);
}

export const POST = withApiLogging(
  '/api/auth/evolution/send-otp',
  async (req: Request) => {
    const { phone: rawPhone, mode = 'login' } = (await req.json().catch(() => ({}))) as { 
      phone?: string; 
      mode?: 'login' | 'register';
    };
    if (!rawPhone) return NextResponse.json({ error: 'Phone number required' }, { status: 400 });

    const phone = toE164(rawPhone);
    if (!/^\+91\d{10}$/.test(phone)) {
      return NextResponse.json({ error: 'Enter a valid 10-digit mobile number' }, { status: 400 });
    }

    // Skip user existence check for test phone numbers
    if (!isTestPhone(phone)) {
      // Check if user exists for login/register mode
      const service = createServiceSupabase();
      const { data: list, error: listErr } = await service.auth.admin.listUsers({ perPage: 200 });
      if (listErr) return NextResponse.json({ error: listErr.message }, { status: 500 });
      
      const phoneNormalized = phone.replace('+', '');
      const phoneDigits = phone.replace(/\D/g, '').slice(-10);
      let existing = list.users.find(
        (u) => u.phone === phoneNormalized || u.phone === phone || u.phone?.endsWith(phoneDigits)
      );

      if (!existing) {
        // Fallback: check profiles table (e.g. rider or seller registered via admin console)
        const { data: profile } = await service
          .from('profiles')
          .select('id')
          .or(`phone.eq.${phoneNormalized},phone.eq.${phoneDigits},phone.eq.+91${phoneDigits}`)
          .maybeSingle();

        if (profile) {
          existing = list.users.find((u) => u.id === profile.id);
          // Sync phone into auth.users if it was missing
          if (existing && !existing.phone) {
            await service.auth.admin.updateUserById(existing.id, {
              phone,
              phone_confirm: true,
            });
          }
        }
      }

      if (mode === 'login' && !existing) {
        return NextResponse.json({ error: 'No account found with this number. Please register first.' }, { status: 404 });
      }
      if (mode === 'register' && existing) {
        return NextResponse.json({ error: 'Account already exists. Please log in instead.' }, { status: 409 });
      }
    }

    const { success } = await authRatelimit.limit(`evo-send:${phone}`);
    if (!success) {
      return NextResponse.json(
        { error: 'Too many codes requested. Try again shortly.' },
        { status: 429 }
      );
    }

    const code = generateOtp();
    await storeOtp(phone, code);

    // For test phones, skip actual WhatsApp send - OTP is stored in Redis for verification
    if (isTestPhone(phone)) {
      return NextResponse.json({ ok: true, testMode: true });
    }

    const bodyText = `Your Grabonn verification code is: ${code}\n\nDo not share this code with anyone.`;

    // Use text message only - button messages may fail on some Evolution API versions
    try {
      const { instanceName } = getEvolutionConfig();
      await sendTextMessage(instanceName, phone, bodyText);
      return NextResponse.json({ ok: true });
    } catch (err) {
      console.error('[evolution/send-otp] Failed to send OTP:', err);
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Failed to send OTP';
      return NextResponse.json({ error: message }, { status: 502 });
    }
  },
  { rateLimit: 'auth' }
);