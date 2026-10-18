import { startDemoTestChild } from '../../src/demo-test/child.js';
import { FakeExchangeGateway } from './fake-exchange-gateway.js';
import { DemoObserver } from '../../src/demo-test/observer.js';

// Never instantiate a real exchange observer in the offline process fixture.
const observer = new DemoObserver({
  bitget: { async loadMarkets() { throw new Error('offline observer not configured'); }, async request() { throw new Error('offline transport blocked'); } },
  okx: { async loadMarkets() { throw new Error('offline observer not configured'); }, async request() { throw new Error('offline transport blocked'); } }
});
void startDemoTestChild({ gatewayFactory: id => new FakeExchangeGateway(id), observer });
