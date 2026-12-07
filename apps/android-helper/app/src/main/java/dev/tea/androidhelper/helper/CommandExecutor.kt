package dev.tea.androidhelper.helper

import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.HelperCommand

/** Single dispatch entry for the whole command set. */
interface CommandExecutor {
    suspend fun execute(command: HelperCommand): CommandResult
}
