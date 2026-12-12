import { clientRoute } from '../../../../src/http/route';
import { unreadHandler } from '../../../../src/routes/messages';

// POST /api/v1/messages/:id/unread (Bearer JWT); the dynamic segment arrives as req.query.id
export default clientRoute(['POST'], unreadHandler);
