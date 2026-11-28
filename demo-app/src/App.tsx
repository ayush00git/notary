import { useState } from 'react';
import { useFlags, useFlagsmith, useFlagsmithLoading } from '@flagsmith/flagsmith/react';
import { clearSession, saveSession, type Session } from './session';

const PRODUCT = {
  id: 'mug',
  name: 'Enamel camping mug',
  priceCents: 1800,
  blurb: 'Steel under enamel, light enough to clip to a pack and tough enough to sit on the fire.',
  facts: [
    ['Capacity', '350 ml'],
    ['Weight', '140 g'],
    ['Finish', 'White enamel, black rim'],
  ],
};

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// The two checkout buttons under test. "control" is the flag's own value.
const LABELS = { control: 'Checkout', buy_now: 'Buy now' } as const;
type Variant = keyof typeof LABELS;

type Step = 'cart' | 'confirm' | 'done';
const STEP_NAMES: Record<Step, string> = { cart: 'Cart', confirm: 'Review', done: 'Done' };

export function App({ flagName, session }: { flagName: string; session: Session | null }) {
  const flagsmith = useFlagsmith();
  const loading = useFlagsmithLoading();
  const flags = useFlags([flagName]);

  const [userId, setUserId] = useState(session?.userId ?? null);
  const [cart, setCart] = useState<string[]>(session?.cart ?? []);
  const [step, setStep] = useState<Step>('cart');
  const [purchased, setPurchased] = useState<boolean | null>(null);

  const variant: Variant = flags[flagName]?.value === 'control' ? 'control' : 'buy_now';
  const total = money(PRODUCT.priceCents * cart.length);

  async function signIn(id: string) {
    await flagsmith.identify(id);
    setUserId(id);
    saveSession({ userId: id, cart });
  }

  // Back to a signed-out store with an empty cart, so someone else can sign in.
  async function signOut() {
    clearSession();
    await flagsmith.logout();
    setUserId(null);
    setCart([]);
    setStep('cart');
    setPurchased(null);
  }

  function addToCart() {
    const next = [...cart, PRODUCT.id];
    setCart(next);
    if (userId) saveSession({ userId, cart: next });
  }

  function checkout() {
    flagsmith.trackExposureEvent(flagName, { value: variant });
    setStep('confirm');
  }

  async function finish(placeOrder: boolean) {
    if (placeOrder) flagsmith.trackEvent('purchase');
    await flagsmith.flushEvents();
    setPurchased(placeOrder);
    setStep('done');
  }

  return (
    <div className="page">
      <header className="topbar">
        <span className="brand">Camp Store</span>
        {userId && (
          <div className="topbar-meta">
            <span>
              <span className="signed-in-label">Signed in as </span>
              <b data-testid="user">{userId}</b>
            </span>
            <span className="cart-count">Cart {cart.length}</span>
            <button className="link" data-testid="sign-out" onClick={signOut}>
              Sign out
            </button>
          </div>
        )}
      </header>

      <main
        className="stage"
        data-step={step}
        data-variant={variant}
        data-flags-source={loading?.source ?? 'NONE'}
      >
        {!userId && <SignIn onSignIn={signIn} />}

        {userId && (
          <ol className="steps">
            {(Object.keys(STEP_NAMES) as Step[]).map((name) => (
              <li key={name} className={name === step ? 'current' : undefined}>
                {STEP_NAMES[name]}
              </li>
            ))}
          </ol>
        )}

        {userId && step === 'cart' && (
          <section>
            <div className="card product">
              <div className="product-art">
                <MugArt />
              </div>
              <div className="product-body">
                <p className="eyebrow">Camp kitchen</p>
                <h1>{PRODUCT.name}</h1>
                <p className="price">{money(PRODUCT.priceCents)}</p>
                <p className="lede">{PRODUCT.blurb}</p>
                <ul className="facts">
                  {PRODUCT.facts.map(([label, value]) => (
                    <li key={label}>
                      <span>{label}</span>
                      <span>{value}</span>
                    </li>
                  ))}
                </ul>
                <button className="quiet wide" data-testid="add" onClick={addToCart}>
                  Add to cart
                </button>
              </div>
            </div>

            {cart.length > 0 && (
              <div className="card cart-bar">
                <p>
                  {cart.length} item(s) in your cart
                  <small>Subtotal {total}</small>
                </p>
                <button data-testid="checkout" data-label={LABELS[variant]} onClick={checkout}>
                  {LABELS[variant]}
                </button>
              </div>
            )}
          </section>
        )}

        {step === 'confirm' && (
          <section className="card narrow">
            <h2>Review your order</h2>
            <ul className="summary">
              <li>
                <span>
                  {PRODUCT.name} <span className="sub">× {cart.length}</span>
                </span>
                <span>{total}</span>
              </li>
              <li>
                <span className="sub">Shipping</span>
                <span className="sub">Free</span>
              </li>
              <li>
                <span>Ready to pay</span>
                <span>{total}</span>
              </li>
            </ul>
            <div className="actions">
              <button data-testid="place-order" onClick={() => finish(true)}>
                Place order
              </button>
              <button className="quiet" data-testid="not-now" onClick={() => finish(false)}>
                Not now
              </button>
            </div>
          </section>
        )}

        {step === 'done' && (
          <section className="card narrow">
            <span className={purchased ? 'badge' : 'badge hollow'} aria-hidden="true">
              {purchased ? <CheckIcon /> : <BookmarkIcon />}
            </span>
            <h2 data-testid="done" data-purchased={String(purchased)}>
              {purchased ? 'Thanks for your order!' : 'Your cart is saved for later.'}
            </h2>
            <p className="lede">
              {purchased
                ? 'A confirmation is on its way. Your mug ships within two days.'
                : 'Nothing was charged. Come back whenever you are ready.'}
            </p>
          </section>
        )}
      </main>

      <footer className="footer">
        <span>Free shipping over $15</span>
        <span>30-day returns</span>
        <span>Made to be used outdoors</span>
      </footer>
    </div>
  );
}

function SignIn({ onSignIn }: { onSignIn: (id: string) => void }) {
  const [id, setId] = useState('');
  return (
    <form className="card narrow" onSubmit={(e) => { e.preventDefault(); if (id) onSignIn(id); }}>
      <p className="eyebrow">Welcome</p>
      <h1>Sign in to shop</h1>
      <p className="lede">Your cart is kept for you between visits.</p>
      <label>
        Email or user id
        <input data-testid="user-id" value={id} onChange={(e) => setId(e.target.value)} autoComplete="username" />
      </label>
      <button data-testid="sign-in" type="submit">Sign in</button>
    </form>
  );
}

function MugArt() {
  return (
    <svg viewBox="0 0 320 320" role="img" aria-label={PRODUCT.name}>
      <ellipse cx="160" cy="268" rx="96" ry="9" fill="var(--ink)" opacity="0.1" />
      <path d="M234 132h18a36 36 0 0 1 0 72h-16" fill="none" stroke="var(--ink)" strokeWidth="13" strokeLinecap="round" />
      <path
        d="M82 98h156v122a36 36 0 0 1-36 36h-84a36 36 0 0 1-36-36z"
        fill="var(--surface)"
        stroke="var(--ink)"
        strokeWidth="4"
        strokeLinejoin="round"
      />
      <ellipse cx="160" cy="98" rx="78" ry="15" fill="var(--panel)" stroke="var(--ink)" strokeWidth="7" />
      <g fill="var(--ink)" opacity="0.55">
        <circle cx="112" cy="150" r="2.4" />
        <circle cx="139" cy="196" r="1.8" />
        <circle cx="176" cy="142" r="1.6" />
        <circle cx="203" cy="182" r="2.6" />
        <circle cx="121" cy="226" r="1.6" />
        <circle cx="188" cy="230" r="2" />
        <circle cx="158" cy="168" r="1.4" />
      </g>
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

function BookmarkIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 4h10v16l-5-4-5 4z" />
    </svg>
  );
}
