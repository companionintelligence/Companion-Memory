import { Injectable } from '@nestjs/common';

import type { UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { FileService, type FileTextCoverage } from '@ci/domains/files';

import { Loader } from './Loader';

@Injectable()
export class FileTextCoverageLoader extends Loader<FileTextCoverage | null> {
  constructor(
    private readonly fileService: FileService,
    protected readonly logger: LoggerService,
  ) {
    super();
    this.logger.setContext(FileTextCoverageLoader.name);
  }

  protected async batchLoad(context: UserServiceContext, ids: readonly string[]) {
    const rows = await this.fileService.findTextCoverage(context, ids);

    return this.rekey(ids, rows, (row) => row.fileId);
  }
}
