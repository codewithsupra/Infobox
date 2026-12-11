import { clientRoute } from '../../../src/http/route';
import { sendHandler } from '../../../src/routes/messages';

// POST /api/v1/messages/send (Bearer JWT)
export default clientRoute(['POST'], sendHandler);
