#!/usr/bin/env node
import { installSqliteWarningFilter } from '@fleet/work-execution';

import { main } from './index.js';

installSqliteWarningFilter();
main();
