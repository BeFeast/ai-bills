import { expect, it, vi } from 'vitest';
import { parsePrintView } from '../collector/ai-gmail-receipts.mjs';

it('reads the date from the Gmail print message header row', () => {
  // Synthetic detached DOM: the message table owns the header row, and the
  // receipt body contains a nested table with an unrelated invoice date.
  const message = {
    querySelector(selector: string) {
      if (selector === ':scope > tbody > tr') {
        return { cells: [{ textContent: 'Fixture Sender' }, { textContent: 'Wed, Dec 2, 2026 at 4:08 PM' }] };
      }
      if (selector === 'table') return { textContent: 'Invoice: May 3, 2025' };
      return null;
    },
    cloneNode: () => ({ textContent: 'Synthetic receipt', querySelectorAll: () => [] }),
  };
  const parseFromString = vi.fn(() => ({
    querySelectorAll: (selector: string) => selector === '.message' ? [message] : [],
    querySelector: () => ({ textContent: 'Fixture subject' }),
  }));
  vi.stubGlobal('DOMParser', class { parseFromString = parseFromString; });
  try {
    const html = '<table class="message"><tbody><tr><td><font><b>Fixture Sender</b></font></td>' +
      '<td><font>Wed, Dec 2, 2026 at 4:08 PM</font></td></tr>' +
      '<tr><td colspan="2"><table><tr><td>Invoice: May 3, 2025</td></tr></table></td></tr></tbody></table>';
    expect(parsePrintView(html, 'deadbeef')).toEqual([{
      id: 'deadbeef:0', date: '2026-12-02', at: '2026-12-02T16:08:00Z',
      from: 'Fixture Sender', subject: 'Fixture subject', text: 'Synthetic receipt',
    }]);
    expect(parseFromString).toHaveBeenCalledWith(html, 'text/html');
  } finally {
    vi.unstubAllGlobals();
  }
});
