import { getAuth } from '../functions/shared/firebaseAdmin.js';
import { app } from './firebase.js';

export const auth = getAuth(app);
