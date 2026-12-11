import { hot, load, save } from '../lamp-game.js';
import { createCarDamage } from './car-damage.js';
export { isDamageableCar, parkingCarId } from './car-damage.js';

// Kept across code reloads, just like the city's streamed parts.
export const carDamage = hot(import.meta).keep('carDamageV2', () => createCarDamage({
  saved: load('carState'), write: (state) => save('carState', state)
}));
