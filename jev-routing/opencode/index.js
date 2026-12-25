import { Plugin } from '@opencode/plugin';
import { setup } from './route.mjs';
import { rules } from './rules.mjs';

export default Plugin.define({
  id: 'model-tools.jev',
  async setup(ctx) {
    await setup(ctx);
    await rules(ctx);
  },
});
