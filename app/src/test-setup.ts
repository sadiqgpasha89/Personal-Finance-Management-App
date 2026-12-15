// Every core test runs as the 'core' service with throw-away keys; no test ever needs (or sees) a deployment key.
import { setServiceAuth } from './lib/integrations/services';
import { ids, trust } from '../../packages/shared/src/testing';
setServiceAuth(ids.core, trust);
