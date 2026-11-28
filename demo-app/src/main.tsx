import React from 'react';
import { createRoot } from 'react-dom/client';
import flagsmith from '@flagsmith/flagsmith';
import { FlagsmithProvider } from '@flagsmith/flagsmith/react';
import { App } from './App';
import { loadSession } from './session';
import './styles.css';

const API = import.meta.env.VITE_FLAGSMITH_API ?? 'http://localhost:8000/api/v1/';
const EVENTS = import.meta.env.VITE_FLAGSMITH_EVENTS ?? 'http://localhost:8000/api/';
const ENV_KEY = import.meta.env.VITE_FLAGSMITH_ENV_KEY;

// The experiment flag comes from the URL so one server can serve any run:
//   http://localhost:5173/?flag=checkout_button_ab12
const flagName = new URLSearchParams(window.location.search).get('flag') ?? 'checkout_button';

// A shopper who signed in on an earlier visit is identified straight away.
const session = loadSession();

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <FlagsmithProvider
      flagsmith={flagsmith}
      options={{
        environmentID: ENV_KEY,
        api: API,
        identity: session?.userId,
        enableEvents: true,
        eventProcessorConfig: { eventsApiUrl: EVENTS, flushInterval: 1000 },
      }}
    >
      <App flagName={flagName} session={session} />
    </FlagsmithProvider>
  </React.StrictMode>,
);
