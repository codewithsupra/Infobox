import { clientRoute } from '../../../../src/http/route';
import { callbackHandler } from '../../../../src/routes/auth';

// GET /api/v1/auth/google/callback (no Bearer token: this route establishes the session)
export default clientRoute(['GET'], callbackHandler);
