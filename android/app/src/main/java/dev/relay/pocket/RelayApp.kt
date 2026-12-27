package dev.relay.pocket

import android.app.Application
import android.content.Context

class RelayApp : Application() {
    val hosts by lazy { Hosts(this) }

    override fun onCreate() {
        super.onCreate()
        Notices.createChannels(this)
    }
}

val Context.hosts get() = (applicationContext as RelayApp).hosts
