import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { EngineResolver, toSdkTraits } from '../src/flagsmith/engine.ts';
import { parseNumericValue, parseTraits } from '../src/flagsmith/events.ts';

describe('parseTraits', () => {
  it('parses a JSON object', () => {
    expect(parseTraits('{"plan":"pro","seats":3}')).toEqual({ plan: 'pro', seats: 3 });
  });

  it('treats null, malformed JSON and non-objects as no traits', () => {
    expect(parseTraits(null)).toBeNull();
    expect(parseTraits('{not json')).toBeNull();
    expect(parseTraits('[1,2]')).toBeNull();
    expect(parseTraits('"text"')).toBeNull();
  });
});

describe('parseNumericValue', () => {
  it('parses numbers stored as text', () => {
    expect(parseNumericValue('99.5')).toBe(99.5);
    expect(parseNumericValue('0')).toBe(0);
  });

  it('returns null for missing or non-numeric values', () => {
    expect(parseNumericValue(null)).toBeNull();
    expect(parseNumericValue('')).toBeNull();
    expect(parseNumericValue('buy_now')).toBeNull();
  });
});

describe('toSdkTraits', () => {
  it('keeps scalar traits and drops the rest', () => {
    expect(toSdkTraits({ plan: 'pro', seats: 3, beta: true, nested: { a: 1 }, none: null })).toEqual({
      plan: 'pro',
      seats: 3,
      beta: true,
    });
  });

  it('returns undefined when nothing usable is left', () => {
    expect(toSdkTraits(null)).toBeUndefined();
    expect(toSdkTraits({ nested: {} })).toBeUndefined();
  });
});

describe('EngineResolver', () => {
  it('refuses a client-side key, which cannot fetch the environment document', () => {
    expect(() => new EngineResolver({ apiUrl: 'http://localhost:8000', serverKey: 'abc', featureName: 'f', experimentId: 1 })).toThrow(
      /server-side/,
    );
  });
});

describe('loadConfig', () => {
  const full = {
    FLAGSMITH_ADMIN_API_KEY: 'admin',
    FLAGSMITH_ENVIRONMENT_KEY: 'env',
    FLAGSMITH_SERVER_KEY: 'ser.x',
  };

  it('applies local defaults and trims a trailing slash', () => {
    const config = loadConfig({ ...full, FLAGSMITH_API_URL: 'http://localhost:8000/' });
    expect(config.apiUrl).toBe('http://localhost:8000');
    expect(config.databaseUrl).toContain('127.0.0.1:54320');
  });

  it('falls back to the names written by infra/bootstrap.sh', () => {
    const config = loadConfig({
      FLAGSMITH_ADMIN_API_KEY: 'admin',
      FLAGSMITH_ENV_KEY_DEVELOPMENT: 'dev-env',
      FLAGSMITH_SERVER_KEY_DEVELOPMENT: 'ser.dev',
    });
    expect(config.environmentKey).toBe('dev-env');
    expect(config.serverKey).toBe('ser.dev');
  });

  it('names every missing variable', () => {
    expect(() => loadConfig({})).toThrow(/FLAGSMITH_ADMIN_API_KEY, FLAGSMITH_ENVIRONMENT_KEY, FLAGSMITH_SERVER_KEY/);
  });
});
