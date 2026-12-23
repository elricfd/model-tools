import { Plugin } from '@opencode/plugin';
import { setup } from './route.mjs';

export default Plugin.define({ id: 'model-tools.jev', setup: (ctx) => setup(ctx) });
