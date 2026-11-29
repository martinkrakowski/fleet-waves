// Implemented for lane TD2 (the owner to-do list, owner-todo plan TD-D1/TD-D2).
/**
 * ReadOwnerTodoPort: the `/todo` read model — open owner items plus owner
 * questions no item references, narrowed and closed by TD1b's derivation.
 * Reading writes nothing; the list is never stored as an owner item.
 */

import type { OwnerTodoList } from '../../../domain/owner-todo.js';

export interface ReadOwnerTodoRequest {
  /** Overrides the clock for the read instant; a canonical ISO instant. */
  readonly nowIso?: string;
}

export type ReadOwnerTodoResult =
  | { readonly outcome: 'read'; readonly todo: OwnerTodoList }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' };

export interface ReadOwnerTodoPort {
  readOwnerTodo(request?: ReadOwnerTodoRequest): Promise<ReadOwnerTodoResult>;
}
