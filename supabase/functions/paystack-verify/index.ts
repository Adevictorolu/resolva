// Supabase Edge Function: paystack-verify
// Supports:
//   - action: "verify" (default) — Verifies a Paystack transaction (Bank Transfer, Card, Bank, USSD, QR, Mobile Money)
//     and credits the authenticated user's wallet via `credit_wallet_paystack`.
//   - action: "initialize" — Initializes a Paystack transaction with all payment channels enabled
//     (`card`, `bank`, `ussd`, `qr`, `mobile_money`, `bank_transfer`).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const ALL_PAYSTACK_CHANNELS = [
  'card',
  'bank',
  'ussd',
  'qr',
  'mobile_money',
  'bank_transfer',
];

function formatChannelLabel(channel: string): string {
  switch (channel.toLowerCase()) {
    case 'card':
      return 'Paystack (Debit Card)';
    case 'bank_transfer':
    case 'dedicated_nuban':
      return 'Paystack (Bank Transfer)';
    case 'bank':
      return 'Paystack (Bank)';
    case 'ussd':
      return 'Paystack (USSD)';
    case 'qr':
      return 'Paystack (QR)';
    case 'mobile_money':
      return 'Paystack (Mobile Money)';
    default:
      return `Paystack (${channel || 'Online'})`;
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const paystackSecret = Deno.env.get('PAYSTACK_SECRET_KEY') ?? '';
    if (!paystackSecret) {
      return jsonResponse(
        { status: false, message: 'Paystack secret key is not configured on backend.' },
        500,
      );
    }

    const payload = await req.json().catch(() => ({}));
    const action = String(payload?.action || 'verify').toLowerCase();

    // ── INITIALIZE MULTI-CHANNEL PAYSTACK TRANSACTION ──
    if (action === 'initialize') {
      const email = String(payload?.email || '').trim();
      const amountKobo = Number(payload?.amount_kobo || Math.round(Number(payload?.amount_naira || 0) * 100));
      const reference = String(payload?.reference || '').trim();
      const channels = Array.isArray(payload?.channels) && payload.channels.length > 0
        ? payload.channels
        : ALL_PAYSTACK_CHANNELS;

      if (!email || !amountKobo || amountKobo < 10000) {
        return jsonResponse(
          { status: false, message: 'Valid email and minimum amount (₦100) are required.' },
          400,
        );
      }

      const initRes = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${paystackSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email,
          amount: String(amountKobo),
          currency: 'NGN',
          reference: reference || undefined,
          channels,
          callback_url: payload?.callback_url || undefined,
          metadata: payload?.metadata || { purpose: 'RESOLVA Wallet Funding' },
        }),
      });

      const initJson = await initRes.json();
      if (!initRes.ok || !initJson?.status) {
        return jsonResponse(
          { status: false, message: initJson?.message || 'Failed to initialize Paystack payment.' },
          400,
        );
      }

      return jsonResponse({
        status: true,
        message: 'Paystack transaction initialized.',
        data: initJson.data,
      });
    }

    // ── VERIFY PAYSTACK TRANSACTION (ALL CHANNELS INCLUDING BANK TRANSFER) ──
    const reference = String(payload?.reference || '').trim();
    if (!reference) {
      return jsonResponse({ status: false, message: 'Missing transaction reference.' }, 400);
    }

    const verifyRes = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${paystackSecret}`,
          'Content-Type': 'application/json',
        },
      },
    );
    const verifyJson = await verifyRes.json();

    if (!verifyRes.ok || !verifyJson?.status || verifyJson?.data?.status !== 'success') {
      return jsonResponse(
        {
          status: false,
          message: verifyJson?.message || 'Transaction not yet confirmed on Paystack.',
          data: verifyJson?.data ?? null,
        },
        400,
      );
    }

    const txData = verifyJson.data;
    const amountNaira = Number(txData.amount || 0) / 100;
    const channel = String(txData.channel || 'paystack');
    const paymentMethod = formatChannelLabel(channel);
    const paidAt = String(txData.paid_at || txData.created_at || new Date().toISOString());
    const gatewayResponse = String(txData.gateway_response || 'Approved');

    let walletBalance: number | null = null;
    const authHeader = req.headers.get('Authorization');
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? req.headers.get('apikey') ?? '';

    if (authHeader && supabaseUrl && supabaseAnonKey) {
      try {
        const supabase = createClient(supabaseUrl, supabaseAnonKey, {
          global: { headers: { Authorization: authHeader } },
        });
        const { data: newBalance } = await supabase.rpc('credit_wallet_paystack', {
          p_reference: reference,
          p_amount: amountNaira,
          p_payment_method: paymentMethod,
          p_channel: channel,
          p_metadata: txData,
        });
        if (typeof newBalance === 'number') {
          walletBalance = newBalance;
        }
      } catch (_) {
        // Non-fatal: client also syncs wallet balance safely
      }
    }

    return jsonResponse({
      status: true,
      message: 'Payment verified via Paystack.',
      data: {
        reference: String(txData.reference || reference),
        amount_naira: amountNaira,
        channel,
        payment_method: paymentMethod,
        currency: String(txData.currency || 'NGN'),
        gateway_response: gatewayResponse,
        paid_at: paidAt,
        wallet_balance: walletBalance,
      },
    });
  } catch (err) {
    return jsonResponse({ status: false, message: String(err) }, 500);
  }
});
