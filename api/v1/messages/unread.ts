import { clientRoute } from '../../../src/http/route';
import { batchUnreadHandler } from '../../../src/routes/messages';

// POST /api/v1/messages/unread (Bearer JWT): batch mark-as-unread
export default clientRoute(['POST'], batchUnreadHandler);
