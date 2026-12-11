import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

export async function loadUsagePricing(path: string) {
  const source = await readFile(path, 'utf8').catch(() => { throw new Error('Cannot read the pricing file'); });
  let pricing;
  try { pricing = parse(source); } catch { throw new Error('Invalid pricing YAML'); }
  const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!record(pricing) || !record(pricing.models) || (pricing.defaults !== undefined && !record(pricing.defaults))) {
    throw new Error('Pricing YAML must contain a models map and may contain a defaults map');
  }
  return { models: pricing.models, defaults: pricing.defaults ?? {} };
}
