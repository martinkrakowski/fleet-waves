import type { EndpointRead, LiveEndpointResult } from "./transport";

export const TODO_PATH = "/v1/todo";

/**
 * The `GET /v1/todo` reader. Optional on the composed client so existing test
 * fakes that spell out only the readers they exercise stay assignable; the
 * real client always provides it, and the To-do server loader treats an
 * absent reader as not-configured.
 */
export interface TodoReaders {
  fetchTodo?<T>(fallback: T): Promise<LiveEndpointResult<T>>;
}

export function createTodoReaders(read: EndpointRead): TodoReaders {
  return {
    fetchTodo: async <T>(fallback: T): Promise<LiveEndpointResult<T>> =>
      read(TODO_PATH, fallback),
  };
}
