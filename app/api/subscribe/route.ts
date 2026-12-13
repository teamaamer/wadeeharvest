import { NextResponse, type NextRequest } from "next/server";

// Adds a "Sign up for updates" email to Shopify's subscriber list
// (Shopify admin > Customers > Email subscribers), the same list the old
// Shopify site's sign-up forms filled.
//
// It stays switched off until SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET are
// set in Vercel. Until then it answers { saved: false } and the sign-up still
// reaches the Wadee Harvest inbox by email (see src/lib/forms.ts).
//
// To switch it on:
//   1. Shopify Dev Dashboard (dev.shopify.com) > Apps > Create app. Give the
//      app the Admin API scopes read_customers and write_customers, release
//      the version, and install the app on the Wadee Harvest store.
//   2. In the app's Settings, copy the Client ID and Client secret.
//   3. Vercel > Project > Settings > Environment Variables: add
//      SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET (do NOT prefix them with
//      NEXT_PUBLIC_; they must stay on the server), then redeploy.
//   If NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN is not the store's .myshopify.com
//   address, also add SHOPIFY_ADMIN_STORE_DOMAIN with that address.
//
// Shopify no longer issues permanent Admin API keys for new apps. The client
// ID and secret are exchanged for an access token that lasts 24 hours, so the
// token is fetched when needed and reused until it is about to expire.

const CLIENT_ID = process.env.SHOPIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const STORE_DOMAIN =
  process.env.SHOPIFY_ADMIN_STORE_DOMAIN || process.env.NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN;
const API_VERSION = "2026-10";

let cachedToken: { value: string; expiresAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  // Reuse the token until a minute before Shopify expires it.
  if (cachedToken && cachedToken.expiresAt - 60_000 > Date.now()) {
    return cachedToken.value;
  }
  const response = await fetch(`https://${STORE_DOMAIN}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: CLIENT_ID as string,
      client_secret: CLIENT_SECRET as string,
    }),
    cache: "no-store",
  });
  const body = (await response.json().catch(() => null)) as {
    access_token?: string;
    expires_in?: number;
  } | null;
  if (!response.ok || !body?.access_token) {
    throw new Error(`Shopify did not issue an access token (${response.status})`);
  }
  cachedToken = {
    value: body.access_token,
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
  };
  return cachedToken.value;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type AdminResult<T> = { data?: T; errors?: unknown };

async function adminRequest<T>(
  query: string,
  variables: Record<string, unknown>
): Promise<T> {
  const response = await fetch(
    `https://${STORE_DOMAIN}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": await getAccessToken(),
      },
      body: JSON.stringify({ query, variables }),
      cache: "no-store",
    }
  );
  // A rejected token is dropped so the next sign-up fetches a fresh one.
  if (response.status === 401) cachedToken = null;
  const body = (await response.json().catch(() => null)) as AdminResult<T> | null;
  if (!response.ok || !body || body.errors || !body.data) {
    throw new Error(`Shopify Admin API request failed (${response.status})`);
  }
  return body.data;
}

const FIND_CUSTOMER = `
  query FindCustomer($email: String!) {
    customerByIdentifier(identifier: { emailAddress: $email }) {
      id
      defaultEmailAddress { marketingState }
    }
  }
`;

const CREATE_SUBSCRIBER = `
  mutation CreateSubscriber($input: CustomerInput!) {
    customerCreate(input: $input) {
      customer { id }
      userErrors { field message }
    }
  }
`;

const UPDATE_CONSENT = `
  mutation UpdateConsent($input: CustomerEmailMarketingConsentUpdateInput!) {
    customerEmailMarketingConsentUpdate(input: $input) {
      customer { id }
      userErrors { field message }
    }
  }
`;

type FoundCustomer = {
  customerByIdentifier: {
    id: string;
    defaultEmailAddress: { marketingState: string } | null;
  } | null;
};
type UserErrors = { userErrors: { field: string[] | null; message: string }[] };

export async function POST(request: NextRequest) {
  // Only accept sign-ups sent from this website's own pages.
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== request.headers.get("host")) {
    return NextResponse.json({ saved: false }, { status: 403 });
  }

  let body: { email?: unknown; website?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ saved: false }, { status: 400 });
  }

  // "website" is a hidden field real visitors never fill in; bots do.
  if (typeof body.website === "string" && body.website !== "") {
    return NextResponse.json({ saved: false });
  }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    return NextResponse.json({ saved: false }, { status: 400 });
  }

  if (!CLIENT_ID || !CLIENT_SECRET || !STORE_DOMAIN) {
    return NextResponse.json({ saved: false, reason: "not-configured" });
  }

  const consent = {
    marketingState: "SUBSCRIBED",
    marketingOptInLevel: "SINGLE_OPT_IN",
    consentUpdatedAt: new Date().toISOString(),
  };

  try {
    const found = await adminRequest<FoundCustomer>(FIND_CUSTOMER, { email });
    const customer = found.customerByIdentifier;

    if (!customer) {
      const created = await adminRequest<{ customerCreate: UserErrors }>(
        CREATE_SUBSCRIBER,
        { input: { email, tags: ["newsletter"], emailMarketingConsent: consent } }
      );
      if (created.customerCreate.userErrors.length > 0) {
        throw new Error(created.customerCreate.userErrors[0].message);
      }
      return NextResponse.json({ saved: true });
    }

    if (customer.defaultEmailAddress?.marketingState === "SUBSCRIBED") {
      return NextResponse.json({ saved: true });
    }

    const updated = await adminRequest<{
      customerEmailMarketingConsentUpdate: UserErrors;
    }>(UPDATE_CONSENT, {
      input: { customerId: customer.id, emailMarketingConsent: consent },
    });
    if (updated.customerEmailMarketingConsentUpdate.userErrors.length > 0) {
      throw new Error(updated.customerEmailMarketingConsentUpdate.userErrors[0].message);
    }
    return NextResponse.json({ saved: true });
  } catch (error) {
    console.error("Newsletter sign-up could not be saved to Shopify:", error);
    return NextResponse.json({ saved: false }, { status: 502 });
  }
}
