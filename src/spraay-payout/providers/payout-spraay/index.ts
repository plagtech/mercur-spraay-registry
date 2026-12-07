import { ModuleProvider } from '@medusajs/framework/utils';
import { MercurModules } from '@mercurjs/types';

import SpraayPayoutProviderService from './services/spraay-payout';

export { SpraayPayoutProviderService };
export type { SpraayPayoutOptions } from './services/spraay-payout';

export default ModuleProvider(MercurModules.PAYOUT, {
    services: [SpraayPayoutProviderService],
});
