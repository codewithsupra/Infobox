import { clientRoute } from '../../../../src/http/route';
import { startHandler } from '../../../../src/routes/auth';

// GET /api/v1/auth/google/start
export default clientRoute(['GET'], startHandler);
