export function expectedSuperAdminConfig() {
  return {
    uid: process.env.EXPECTED_SUPER_ADMIN_UID?.trim(),
    email: process.env.EXPECTED_SUPER_ADMIN_EMAIL?.trim().toLowerCase(),
  };
}

export function authorizedAdminConfig() {
  const emulatorMode = process.env.NODE_ENV !== 'production' &&
    Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST);
  if (emulatorMode) {
    return {
      uid: process.env.AUTHORIZED_ADMIN_UID?.trim(),
      email: process.env.AUTHORIZED_ADMIN_EMAIL?.trim().toLowerCase(),
    };
  }
  return expectedSuperAdminConfig();
}
