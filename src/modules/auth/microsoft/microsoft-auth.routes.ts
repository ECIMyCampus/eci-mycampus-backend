import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { UserResponseSchema } from '../models/dto/response/auth.response.dto';
import {
  AcceptBodySchema,
  CallbackQuerySchema,
  StartQuerySchema,
  type AcceptBody,
  type CallbackQuery,
  type MicrosoftAuthController,
  type StartQuery,
} from './microsoft-auth.controller';

const TAG = ['Autenticación con Microsoft'];

const AcceptResponseSchema = z.object({
  token: z.string(),
  user: UserResponseSchema,
  volver: z.string(),
});

/** Rutas del acceso con Microsoft: inicio, regreso de Microsoft y aceptación de datos del primer ingreso. */
export function microsoftAuthRoutes(controller: MicrosoftAuthController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    app.get<{ Querystring: StartQuery }>(
      '/microsoft',
      {
        schema: {
          tags: TAG,
          summary: 'Iniciar sesión con Microsoft',
          description:
            'Redirige a Microsoft (código con PKCE). `volver` es la ruta interna a la que regresa la persona; cualquier otra se ignora.',
          querystring: StartQuerySchema,
          response: { 429: ErrorResponseSchema.describe('Demasiados intentos; incluye cabecera Retry-After') },
        },
      },
      controller.start,
    );

    app.get<{ Querystring: CallbackQuery }>(
      '/microsoft/callback',
      {
        schema: {
          tags: TAG,
          summary: 'Regreso de Microsoft',
          description:
            'Valida state, PKCE y token de identidad, el tenant y el dominio de la Escuela. Redirige a la ruta de regreso, a `/bienvenida` (primer ingreso) o a `/login?error=<motivo>`.',
          querystring: CallbackQuerySchema,
          response: { 429: ErrorResponseSchema.describe('Demasiados intentos; incluye cabecera Retry-After') },
        },
      },
      controller.callback,
    );

    const acceptSchema = {
      tags: TAG,
      summary: 'Aceptar el tratamiento de datos y crear el perfil',
      description: 'Primer ingreso: con la aceptación expresa se crea el perfil, se registra la versión del texto y se abre la sesión.',
      body: AcceptBodySchema,
      response: {
        200: AcceptResponseSchema,
        400: ErrorResponseSchema.describe('Datos de entrada malformados'),
        401: ErrorResponseSchema.describe('La sesión de bienvenida caducó o no existe'),
        409: ErrorResponseSchema.describe('Falta la aceptación o el texto de datos cambió'),
        429: ErrorResponseSchema.describe('Demasiados intentos; incluye cabecera Retry-After'),
      },
    };

    app.post<{ Body: AcceptBody }>(
      '/microsoft/aceptar',
      { schema: acceptSchema },
      controller.accept,
    );

    app.post<{ Body: AcceptBody }>(
      '/microsoft/accept',
      { schema: acceptSchema },
      controller.accept,
    );
  };
}
