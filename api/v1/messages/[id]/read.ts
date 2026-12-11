import { clientRoute } from '../../../../src/http/route';
import { readHandler } from '../../../../src/routes/messages';

// POST /api/v1/messages/:id/read (Bearer JWT); the dynamic segment arrives as req.query.id
export default clientRoute(['POST'], readHandler);
