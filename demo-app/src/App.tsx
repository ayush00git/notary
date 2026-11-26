import { useState } from 'react';
import { useFlags, useFlagsmith, useFlagsmithLoading } from '@flagsmith/flagsmith/react';
import { saveSession, type Session } from './session';

const PRODUCT = { id: 'mug', name: 'Enamel camping mug', price: '$18.00' };

// The two checkout buttons under test. "control" is the flag's own value.
const LABELS = { control: 'Checkout', buy_now: 'Buy now' } as const;
type Variant = keyof typeof LABELS;

type Step = 'cart' | 'confirm' | 'done';

export function App({ flagName, session }: { flagName: string; session: Session | null }) {
  const flagsmith = useFlagsmith();
  const loading = useFlagsmithLoading();
  const flags = useFlags([flagName]);

  const [userId, setUserId] = useState(session?.userId ?? null);
  const [cart, setCart] = useState<string[]>(session?.cart ?? []);
  const [step, setStep] = useState<Step>('cart');
  const [purchased, setPurchased] = useState<boolean | null>(null);

  const variant: Variant = flags[flagName]?.value === 'control' ? 'control' : 'buy_now';

  async function signIn(id: string) {
    await flagsmith.identify(id);
    setUserId(id);
    saveSession({ userId: id, cart });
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
    <main
      style={{ fontFamily: 'system-ui', maxWidth: 420, margin: '40px auto' }}
      data-step={step}
      data-variant={variant}
      data-flags-source={loading?.source ?? 'NONE'}
    >
      <h1>Camp Store</h1>

      {!userId && <SignIn onSignIn={signIn} />}

      {userId && step === 'cart' && (
        <section>
          <p>Signed in as <b data-testid="user">{userId}</b></p>
          <div style={{ border: '1px solid #ccc', padding: 16, borderRadius: 8 }}>
            <h2>{PRODUCT.name}</h2>
            <p>{PRODUCT.price}</p>
            <button data-testid="add" onClick={addToCart}>Add to cart</button>
          </div>
          {cart.length > 0 && (
            <p>
              {cart.length} item(s) in your cart{' '}
              <button data-testid="checkout" data-label={LABELS[variant]} onClick={checkout}>
                {LABELS[variant]}
              </button>
            </p>
          )}
        </section>
      )}

      {step === 'confirm' && (
        <section>
          <p>Ready to pay {PRODUCT.price}?</p>
          <button data-testid="place-order" onClick={() => finish(true)}>Place order</button>{' '}
          <button data-testid="not-now" onClick={() => finish(false)}>Not now</button>
        </section>
      )}

      {step === 'done' && (
        <p data-testid="done" data-purchased={String(purchased)}>
          {purchased ? 'Thanks for your order!' : 'Your cart is saved for later.'}
        </p>
      )}
    </main>
  );
}

function SignIn({ onSignIn }: { onSignIn: (id: string) => void }) {
  const [id, setId] = useState('');
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (id) onSignIn(id); }}>
      <label>
        Email or user id <input data-testid="user-id" value={id} onChange={(e) => setId(e.target.value)} />
      </label>{' '}
      <button data-testid="sign-in" type="submit">Sign in</button>
    </form>
  );
}
