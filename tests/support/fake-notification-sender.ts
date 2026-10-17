import type { DingtalkAttemptResult,FrozenNotificationPayload } from '../../src/monitoring/hedge-monitoring-types.js';
export class FakeNotificationSender {
 readonly calls:FrozenNotificationPayload[]=[];
 readonly results:DingtalkAttemptResult[]=[];
 async send(payload:FrozenNotificationPayload):Promise<DingtalkAttemptResult>{this.calls.push(structuredClone(payload));return this.results.shift()??{kind:'ACCEPTED',evidence:{check:'synthetic accepted'}};}
}
