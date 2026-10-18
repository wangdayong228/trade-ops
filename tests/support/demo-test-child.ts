import { startDemoTestChild } from '../../src/demo-test/child.js';
import { makeDurableDemoExchange } from './demo-test-exchange.js';

globalThis.fetch = async () => { throw new Error('un-injected network forbidden in offline demo child'); };
const exchange = makeDurableDemoExchange(process.argv[2]!);
void startDemoTestChild({ gatewayFactory: id => exchange.gateways[id], observer: exchange.observer, monitorIntervalMs: 25 });
