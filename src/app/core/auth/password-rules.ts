/** Reglas de contraseña de SPECIES (las mismas del registro): 6 a 12 caracteres,
 *  mayúscula, minúscula, al menos un número y sin espacios. auth_backend no las
 *  valida, así que el front no debe mandar una contraseña que no las cumpla. */
export const PASSWORD_PATTERN = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)\S{6,12}$/;
