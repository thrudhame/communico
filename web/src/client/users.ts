import type {
  CreateUser,
  ResetPassword,
  UsersQuery,
} from '../protocol/types.ts';
import type { AdminApi } from './api.ts';

export function createUsersClient(api: AdminApi) {
  function list(query?: UsersQuery, signal?: AbortSignal) {
    return api.request('GET /users', { query, signal });
  }

  function create(body: CreateUser, signal?: AbortSignal) {
    return api.request('POST /users', { body, signal });
  }

  function get(userId: string, signal?: AbortSignal) {
    return api.request('GET /users/:userId', { params: { userId }, signal });
  }

  function resetPassword(
    userId: string,
    body: ResetPassword,
    signal?: AbortSignal,
  ) {
    return api.request('POST /users/:userId/password', {
      params: { userId },
      body,
      signal,
    });
  }

  function deactivate(userId: string, erase?: boolean, signal?: AbortSignal) {
    return api.request('POST /users/:userId/deactivate', {
      params: { userId },
      body: { erase },
      signal,
    });
  }

  function devices(userId: string, signal?: AbortSignal) {
    return api.request('GET /users/:userId/devices', {
      params: { userId },
      signal,
    });
  }

  function revokeDevice(
    userId: string,
    deviceId: string,
    signal?: AbortSignal,
  ) {
    return api.request('DELETE /users/:userId/devices/:deviceId', {
      params: { userId, deviceId },
      signal,
    });
  }

  return {
    list,
    create,
    get,
    resetPassword,
    deactivate,
    devices,
    revokeDevice,
  };
}
