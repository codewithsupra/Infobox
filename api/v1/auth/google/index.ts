import { clientRoute } from '../../../../src/http/route';
import { startHandler } from '../../../../src/routes/auth';

// GET /api/v1/auth/google: the same 302 to Google's consent page as /api/v1/auth/google/start.
// Non-GET is METHOD_NOT_ALLOWED; a configuration failure is CONFIG_ERROR (see toApiError).
export default clientRoute(['GET'], startHandler);
