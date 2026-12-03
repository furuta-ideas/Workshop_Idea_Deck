// The production Durable Object with stand-ins for Genspark, Notion and mail, for
// scripts/check-multiuser.js on the real Cloudflare runtime (local only):
//   npx wrangler dev -c test-support/wrangler-multiuser.jsonc --port 4342
//   node scripts/check-multiuser.js http://localhost:4342
import production, { WorkshopState } from '../cloudflare/worker.js';
import { fakeGenspark, fakeNotion } from './fake-services.js';
import { testPNG } from './fixtures.js';

export class MultiUserProof extends WorkshopState {
  constructor(ctx, env) {
    super(ctx, {
      APP_ORIGIN: 'http://localhost:4342',
      RP_ID: 'localhost',
      BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test',
    });
    this.codes = {};
    this.app.auth.sendOtp = async (email, code) => (this.codes[email] = code);
    this.app.auth.mailConfigured = true;
    // About 4 MB each, like a real generated picture.
    this.fakeAI = fakeGenspark(this.app, { image: testPNG(1600, 900, true) });
    this.fakeNotion = fakeNotion(this.app, { participants: true });
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/api/__proof') {
      const ws = url.searchParams.get('ws');
      return Response.json({
        codes: this.codes,
        ai: this.fakeAI.calls,
        notion: this.fakeNotion.counts,
        rows: (this.fakeNotion.children.get('rows') || []).map(
          (r) => r.properties.名前.title[0].text.content,
        ),
        workshop: ws && this.app.store.get('workshops', ws),
      });
    }
    return super.fetch(request);
  }
}
export default production;
