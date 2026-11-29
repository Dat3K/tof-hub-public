import {ServiceUnavailableException} from '@nestjs/common';

/** No unbounded waiting list; the permit stays held until the actual work settles. */
export class ComputeLimiter {
  private active=0;
  constructor(readonly limit:number) {}
  async run<T>(work:()=>Promise<T>):Promise<T> {
    if(this.active>=this.limit)throw new ServiceUnavailableException({code:'COMPUTE_BUSY',message:'Compute capacity is busy'});
    this.active++;
    try {return await work();} finally {this.active--;}
  }
  get running(){return this.active;}
}
